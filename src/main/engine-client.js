'use strict';

// ============================================================================
// EngineClient：桌面端与 C++ 引擎之间的唯一通道
//
// 启动顺序：
//   1. 先尝试 \\.\pipe\FileUpdateControl（Windows 服务模式）
//   2. 管道不存在才启动本地 resources\engine\java.exe
//
// 两种模式共用 JSON Lines 协议：
//   请求 {id, cmd, ...}
//   响应 {type:"response", id, ok, data|error}
//   事件 {type:"event", event, data}
//
// 服务模式下 stop() 只断开管道，不停止 Windows 服务；
// 本地模式下 stop() 发送 shutdown 并等待进程退出。
// ============================================================================
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');
const readline = require('readline');

const SERVICE_PIPE = '\\\\.\\pipe\\FileUpdateControl';

class EngineClient extends EventEmitter {
  constructor({ app, enginePath, dataDir, serviceOnly = false, localOnly = false }) {
    super();
    this.app = app;
    this.enginePath = enginePath;
    this.dataDir = dataDir;
    this.serviceOnly = serviceOnly;
    this.localOnly = localOnly;
    this.child = null;
    this.socket = null;
    this.input = null;
    this.mode = 'local';
    this.owned = false;
    this.pending = new Map();
    this.nextId = 1;
    this.readyData = null;
    this.running = false;
    this.starting = null;
    this.stderrTail = [];
    this.stopping = false;
    this.restartTimer = null;
    this.restartAttempts = 0;
    this.serviceReconnectTimer = null;
    this.serviceReconnectAttempts = 0;
  }

  static resolveEnginePath({ app, root }) {
    // 仅用于诊断：允许把引擎复制成 java.exe 后做 A/B 测试，正式安装包不使用。
    if (process.env.FU_ENGINE_PATH) {
      return path.resolve(process.env.FU_ENGINE_PATH);
    }
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'engine', 'java.exe');
    }
    return path.join(root, 'engine', 'build', 'java.exe');
  }

  async start() {
    this.stopping = false;
    clearTimeout(this.restartTimer);
    if (this.running) return this.readyData;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      if (!this.localOnly) {
        try {
          if (await this.connectService()) return this.readyData;
        } catch (error) {
          if (this.serviceOnly) {
            throw new Error(`FileUpdateService 管道不可用：${error.message || error}`);
          }
          // 管道不存在时正常回退到本地引擎；管道存在但握手失败时也记录原因。
          if (this.socket) {
            try { this.socket.destroy(); } catch { /* ignore */ }
            this.socket = null;
            this.input = null;
            this.running = false;
          }
          if (!/ENOENT|ECONNREFUSED|timeout/i.test(String(error.message || error))) {
            this.emit('stderr', `服务管道连接失败：${error.message || error}`);
          }
        }
      }
      return this.startLocal();
    })();
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  async connectService() {
    const socket = net.createConnection(SERVICE_PIPE);
    socket.setNoDelay(true);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('service pipe timeout'));
      }, 700);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    this.mode = 'service';
    this.owned = false;
    this.socket = socket;
    this.input = socket;
    this.running = true;
    socket.on('error', (error) => {
      this.emit('protocol-error', { error: String(error), mode: 'service' });
    });
    this.attachReader(socket);
    socket.on('close', () => this.handleServiceClose());
    const state = await this.rpc('get_state', {}, 5000);
    this.readyData = state;
    this.serviceReconnectAttempts = 0;
    this.emit('ready', state);
    return true;
  }

  scheduleServiceReconnect() {
    if (this.stopping) return;
    if (this.serviceReconnectAttempts >= 8) {
      this.emit('status', {
        running: false,
        mode: 'service',
        error: 'FileUpdateService 重连失败，请检查服务状态后点击“重启引擎”',
      });
      return;
    }
    this.serviceReconnectAttempts += 1;
    const delay = Math.min(15000, 1000 * this.serviceReconnectAttempts);
    clearTimeout(this.serviceReconnectTimer);
    this.serviceReconnectTimer = setTimeout(async () => {
      if (this.stopping) return;
      try {
        await this.connectService();
        this.emit('status', { running: true, mode: 'service' });
      } catch {
        this.scheduleServiceReconnect();
      }
    }, delay);
  }

  startLocal() {
    if (!fs.existsSync(this.enginePath)) {
      return Promise.reject(new Error(`未找到 C++ 引擎：${this.enginePath}\n请先运行 npm run build:engine`));
    }
    this.mode = 'local';
    this.owned = true;
    const args = ['--data-dir', this.dataDir];
    const child = spawn(this.enginePath, args, {
      cwd: path.dirname(this.enginePath),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    this.child = child;
    this.input = child.stdin;
    this.running = true;
    child.stdin.on('error', (error) => {
      this.emit('protocol-error', { error: String(error), mode: 'local' });
    });
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      };
      const timeout = setTimeout(() => {
        if (!this.readyData) fail(new Error('C++ 引擎启动超时'));
      }, 20000);
      const finishReady = (data) => {
        if (this.readyData || settled) return;
        settled = true;
        this.readyData = data;
        this.restartAttempts = 0;
        clearTimeout(timeout);
        this.emit('ready', data);
        resolve(data);
      };
      this.attachReader(child.stdout, finishReady);
      child.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8').trim();
        if (!text) return;
        this.stderrTail.push(text);
        if (this.stderrTail.length > 20) this.stderrTail.shift();
        this.emit('stderr', text);
      });
      child.on('error', (error) => {
        this.running = false;
        this.emit('status', { running: false, mode: 'local', error: String(error), stderr: this.stderrTail.join('\n') });
        fail(error);
      });
      child.on('exit', (code, signal) => {
        this.running = false;
        this.readyData = null;
        this.child = null;
        this.input = null;
        if (!settled) fail(new Error(`C++ 引擎启动失败（退出码 ${code}）`));
        if (!this.stopping && this.restartAttempts < 6) {
          this.restartAttempts += 1;
          const delay = Math.min(30000, 1000 * this.restartAttempts);
          this.emit('status', {
            running: false,
            mode: 'local',
            restarting: true,
            message: `C++ 引擎意外退出，${Math.round(delay / 1000)} 秒后自动重启`,
          });
          this.restartTimer = setTimeout(() => {
            this.start().catch((error) => this.emit('status', { running: false, error: String(error) }));
          }, delay);
        }
        for (const [, item] of this.pending) {
          clearTimeout(item.timer);
          item.reject(new Error('C++ 引擎已退出'));
        }
        this.pending.clear();
        this.emit('status', {
          running: false,
          mode: 'local',
          code,
          signal,
          stderr: this.stderrTail.join('\n'),
        });
      });
    });
  }

  attachReader(stream, onReady) {
    let streamFailed = false;
    const onStreamError = (error) => {
      if (streamFailed) return;
      streamFailed = true;
      this.emit('protocol-error', { error: String(error), mode: this.mode });
      if (this.mode === 'service' && this.socket === stream) {
        this.handleServiceClose();
      }
    };
    stream.on('error', onStreamError);
    const reader = readline.createInterface({ input: stream });
    reader.on('error', onStreamError);
    reader.on('line', (line) => {
      if (!line.trim()) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        this.emit('protocol-error', { line, error: String(error) });
        return;
      }
      if (message.type === 'response') {
        const item = this.pending.get(message.id);
        if (!item) return;
        clearTimeout(item.timer);
        this.pending.delete(message.id);
        if (message.ok) item.resolve(message.data);
        else item.reject(new Error(message.error || '引擎命令失败'));
        return;
      }
      if (message.type === 'event') {
        if (message.event === 'ready' && onReady) onReady(message.data);
        this.emit('event', message.event, message.data);
      }
    });
  }

  handleServiceClose() {
    this.running = false;
    this.readyData = null;
    this.socket = null;
    this.input = null;
    for (const [, item] of this.pending) {
      clearTimeout(item.timer);
      item.reject(new Error('服务管道已断开'));
    }
    this.pending.clear();
    if (this.stopping) {
      this.mode = 'local';
      return;
    }
    this.emit('status', {
      running: false,
      mode: 'service',
      restarting: true,
      message: 'FileUpdateService 管道已断开，正在重连',
    });
    this.scheduleServiceReconnect();
  }

  rpc(cmd, payload = {}, timeoutMs = 30000) {
    if (!this.running || !this.input || !this.input.writable) {
      return Promise.reject(new Error('C++ 引擎未运行'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`引擎响应超时：${cmd}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.input.write(JSON.stringify({ id, cmd, ...payload }) + '\n');
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async restart() {
    const wasService = this.mode === 'service';
    await this.stop();
    await new Promise((resolve) => setTimeout(resolve, wasService ? 500 : 250));
    return this.start();
  }

  async stop() {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    clearTimeout(this.serviceReconnectTimer);
    this.restartTimer = null;
    this.serviceReconnectTimer = null;
    if (this.mode === 'service') {
      if (this.socket) {
        try { this.socket.end(); } catch { /* ignore */ }
        this.socket = null;
      }
      this.running = false;
      this.readyData = null;
      this.mode = 'local';
      return;
    }
    if (!this.child) {
      this.running = false;
      return;
    }
    const child = this.child;
    try {
      if (this.running) {
        await Promise.race([
          this.rpc('shutdown', {}, 3000),
          new Promise((resolve) => setTimeout(resolve, 3000)),
        ]);
      }
    } catch {
      // ignore
    }
    await new Promise((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        resolve();
      }, 1500);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.child = null;
    this.input = null;
    this.running = false;
    this.readyData = null;
    this.mode = 'local';
  }
}

module.exports = { EngineClient };
