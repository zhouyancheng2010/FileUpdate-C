'use strict';

// ============================================================================
// WebServer：浏览器控制台
//
// 本地模式：运行在 Electron 主进程，关闭应用即停止。
// 服务模式：由 Windows 服务启动 `FileUpdate.exe --web-only` 托管，
//           关闭桌面窗口后仍继续监听。
//
// 职责仅限传输与调度：
//   - 静态页面 /api/health /api/state /api/events(SSE)
//   - 上传、下载、路径任务
//   - token 鉴权、localhost/局域网绑定
// 真正的文件处理始终由 C++ 引擎完成。
// ============================================================================
const { app } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const Busboy = require('busboy');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
};

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (error) {
        reject(new Error('JSON 格式错误'));
      }
    });
    req.on('error', reject);
  });
}

function sanitizeRelative(raw) {
  let value = String(raw || '').replace(/\\/g, '/');
  value = value.replace(/^[A-Za-z]:/, '');
  const parts = value.split('/').filter((part) => part && part !== '.' && part !== '..');
  if (!parts.length) return '';
  return parts.map((part) => part.replace(/[<>:"|?*\x00-\x1f]/g, '_')).join('/');
}

function safeJoin(root, relative) {
  const normalized = path.normalize(path.join(root, relative));
  const rootWithSep = path.normalize(root + path.sep);
  if (normalized !== root && !normalized.startsWith(rootWithSep)) return null;
  return normalized;
}

function publicIp() {
  const interfaces = os.networkInterfaces();
  for (const items of Object.values(interfaces)) {
    for (const item of items || []) {
      if (item.family === 'IPv4' && !item.internal) return item.address;
    }
  }
  return '127.0.0.1';
}

class WebServer {
  constructor({ engine, root, dataDir, getConfig, onStatus }) {
    this.engine = engine;
    this.root = root;
    this.dataDir = dataDir;
    this.getConfig = getConfig;
    this.onStatus = onStatus || (() => {});
    this.server = null;
    this.info = null;
    this.clients = new Set();
    this.heartbeat = null;
    this.cleanupTimer = null;
    this.uploadJobs = new Map();
    this.engineListener = (name, data) => this.broadcast(name, data);
    this.engine.on('event', this.engineListener);
  }

  getInfo() {
    return this.info;
  }

  isRunning() {
    return Boolean(this.server && this.server.listening);
  }

  matches(config) {
    if (!this.info || !this.isRunning()) return false;
    const requestedPort = Number(this.info.requestedPort || this.info.port);
    return Number(config.webPort) === requestedPort &&
      String(config.webBind || '127.0.0.1') === this.info.bind &&
      String(config.webToken || '') === this.info.token;
  }

  uploadRoot() {
    return path.join(this.dataDir, 'web-uploads');
  }

  async start(config) {
    if (this.isRunning() && this.matches(config)) return this.info;
    await this.stop();
    const requestedPort = Number(config.webPort) || 980;
    let port = requestedPort;
    const bind = config.webBind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
    let token = String(config.webToken || '').trim();
    if (!token) {
      token = crypto.randomBytes(16).toString('hex');
      this.engine.rpc('update_config', { config: { webToken: token } }).catch(() => {});
    }
    fs.mkdirSync(this.uploadRoot(), { recursive: true });
    this.server = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = http.createServer((req, res) => {
        this.handle(req, res).catch((error) => {
          if (!res.headersSent) json(res, 500, { ok: false, error: String(error.message || error) });
          else res.end();
        });
      });
      candidate.keepAliveTimeout = 65000;
      candidate.headersTimeout = 66000;
      try {
        await new Promise((resolve, reject) => {
          const onError = (error) => {
            candidate.removeListener('listening', onListening);
            reject(error);
          };
          const onListening = () => {
            candidate.removeListener('error', onError);
            resolve();
          };
          candidate.once('error', onError);
          candidate.once('listening', onListening);
          candidate.listen(port, bind);
        });
        this.server = candidate;
        break;
      } catch (error) {
        try { candidate.close(); } catch { /* ignore */ }
        if (error.code !== 'EADDRINUSE' || attempt === 9) throw error;
        port += 1;
      }
    }
    this.server.on('error', (error) => {
      this.onStatus({ running: false, error: String(error.message || error) });
    });
    const host = bind === '0.0.0.0' ? publicIp() : '127.0.0.1';
    const query = token ? `?token=${encodeURIComponent(token)}` : '';
    this.info = {
      running: true,
      bind,
      port,
      requestedPort,
      token,
      url: `http://${host}:${port}/${query}`,
      localUrl: `http://127.0.0.1:${port}/${query}`,
      lanUrl: bind === '0.0.0.0' ? `http://${publicIp()}:${port}/${query}` : '',
      allowPathJobs: Boolean(config.webAllowPathJobs),
      maxUploadMb: Number(config.webMaxUploadMb) || 8192,
      startedAt: Date.now(),
    };
    this.cleanupUploads();
    this.cleanupTimer = setInterval(() => this.cleanupUploads(), 60 * 60 * 1000);
    this.heartbeat = setInterval(() => {
      for (const client of this.clients) {
        try { client.write(': keep-alive\n\n'); } catch { /* ignore */ }
      }
    }, 20000);
    this.onStatus(this.info);
    return this.info;
  }

  async stop() {
    clearInterval(this.heartbeat);
    clearInterval(this.cleanupTimer);
    this.heartbeat = null;
    this.cleanupTimer = null;
    for (const client of this.clients) {
      try { client.end(); } catch { /* ignore */ }
    }
    this.clients.clear();
    if (this.server) {
      const server = this.server;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { server.closeAllConnections?.(); } catch { /* ignore */ }
          resolve();
        }, 2500);
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
        try { server.closeAllConnections?.(); } catch { /* ignore */ }
      });
      this.server = null;
    }
    this.info = null;
    this.onStatus({ running: false });
  }

  async dispose() {
    await this.stop().catch(() => {});
    this.engine.removeListener('event', this.engineListener);
  }

  broadcast(name, data) {
    if (!this.clients.size) return;
    const payload = `data: ${JSON.stringify({ name, data, time: Date.now() })}\n\n`;
    for (const client of this.clients) {
      try { client.write(payload); } catch { /* ignore */ }
    }
  }

  expectedToken() {
    return (this.info && this.info.token) || '';
  }

  publicInfo() {
    if (!this.info) return { running: false };
    return {
      ...this.info,
      token: '',
      url: this.info.url.split('?')[0],
      localUrl: this.info.localUrl.split('?')[0],
      lanUrl: this.info.lanUrl ? this.info.lanUrl.split('?')[0] : '',
    };
  }

  authorized(req, url) {
    if (!this.expectedToken()) return true;
    const token = url.searchParams.get('token') || req.headers['x-fileupdate-token'] || '';
    return token === this.expectedToken();
  }

  async handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    if (url.pathname.startsWith('/api/')) {
      if (url.pathname !== '/api/health' && !this.authorized(req, url)) {
        return json(res, 401, { ok: false, error: '访问令牌无效' });
      }
      return this.handleApi(req, res, url);
    }
    return this.serveStatic(req, res, url);
  }

  serveStatic(req, res, url) {
    let relative = decodeURIComponent(url.pathname);
    if (relative === '/' || relative === '') relative = '/index.html';
    if (relative.includes('\0')) return json(res, 400, { ok: false, error: 'bad path' });
    const webRoot = path.join(this.root, 'src', 'web');
    const target = safeJoin(webRoot, relative.replace(/^\/+/, ''));
    if (!target || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
      return json(res, 404, { ok: false, error: 'not found' });
    }
    const ext = path.extname(target).toLowerCase();
    const data = fs.readFileSync(target);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
    });
    res.end(data);
  }

  async handleApi(req, res, url) {
    if (url.pathname === '/api/health' && req.method === 'GET') {
      return json(res, 200, {
        ok: true,
        app: 'FileUpdate Web',
        version: app.getVersion(),
        tokenRequired: Boolean(this.expectedToken()),
        info: this.publicInfo(),
      });
    }
    if (url.pathname === '/api/state' && req.method === 'GET') {
      const state = await this.engine.rpc('get_state', {}, 20000);
      return json(res, 200, { ok: true, state: this.publicState(state), web: this.publicInfo() });
    }
    if (url.pathname === '/api/logs' && req.method === 'GET') {
      const limit = Math.min(3000, Math.max(1, Number(url.searchParams.get('limit')) || 300));
      const data = await this.engine.rpc('get_logs', { limit }, 15000);
      return json(res, 200, { ok: true, logs: data.logs || [] });
    }
    if (url.pathname === '/api/history' && req.method === 'GET') {
      const state = await this.engine.rpc('get_state', {}, 20000);
      return json(res, 200, { ok: true, history: state.history || [] });
    }
    if (url.pathname === '/api/path-job' && req.method === 'POST') {
      if (!this.info.allowPathJobs) return json(res, 403, { ok: false, error: 'Web 路径任务已在桌面端关闭' });
      const body = await readBody(req);
      if (!body.source || !body.output) return json(res, 400, { ok: false, error: '请填写源路径与输出路径' });
      try {
        const job = await this.engine.rpc('start_job', {
          mode: 'directory',
          source: body.source,
          output: body.output,
          resetResume: Boolean(body.resetResume),
          options: { includeArchives: body.includeArchives !== false },
        }, 30000);
        return json(res, 200, { ok: true, job: job.job });
      } catch (error) {
        return json(res, 400, { ok: false, error: String(error.message || error) });
      }
    }
    if (url.pathname === '/api/inplace' && req.method === 'POST') {
      if (!this.isLoopback(req)) return json(res, 403, { ok: false, error: '原地下载只允许本机调用' });
      const body = await readBody(req);
      if (body.confirm !== 'REPLACE') return json(res, 400, { ok: false, error: '缺少确认标记' });
      try {
        const job = await this.engine.rpc('start_job', {
          mode: 'inplace',
          source: body.path,
          output: body.path,
        }, 30000);
        return json(res, 200, { ok: true, job: job.job });
      } catch (error) {
        return json(res, 400, { ok: false, error: String(error.message || error) });
      }
    }
    if (url.pathname === '/api/upload' && req.method === 'POST') {
      return this.handleUpload(req, res);
    }
    const uploadStatus = url.pathname.match(/^\/api\/upload\/([a-f0-9]+)\/status$/);
    if (uploadStatus && req.method === 'GET') {
      return this.uploadStatus(req, res, uploadStatus[1]);
    }
    const uploadDownload = url.pathname.match(/^\/api\/upload\/([a-f0-9]+)\/download$/);
    if (uploadDownload && req.method === 'GET') {
      return this.uploadDownload(req, res, uploadDownload[1], url);
    }
    if (url.pathname === '/api/events' && req.method === 'GET') {
      return this.events(req, res, url);
    }
    return json(res, 404, { ok: false, error: 'API 不存在' });
  }

  publicState(state) {
    return {
      activeJob: state.activeJob || null,
      watch: state.watch || null,
      history: state.history || [],
      config: {
        sourceDir: state.config ? state.config.sourceDir : '',
        outputDir: state.config ? state.config.outputDir : '',
        fileWorkers: state.config ? state.config.fileWorkers : 0,
        includeArchives: state.config ? state.config.includeArchives : true,
      },
    };
  }

  isLoopback(req) {
    const address = req.socket.remoteAddress || '';
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
  }

  eventPayload(name, data) {
    return `data: ${JSON.stringify({ name, data, time: Date.now() })}\n\n`;
  }

  events(req, res, url) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(this.eventPayload('hello', { web: true, time: Date.now() }));
    this.clients.add(res);
    req.on('close', () => this.clients.delete(res));
  }

  async handleUpload(req, res) {
    const maxBytes = (Number(this.info.maxUploadMb) || 8192) * 1024 * 1024;
    const uploadId = crypto.randomBytes(8).toString('hex');
    const base = path.join(this.uploadRoot(), uploadId);
    const sourceRoot = path.join(base, 'source');
    const outputRoot = path.join(base, 'output');
    fs.mkdirSync(sourceRoot, { recursive: true });
    fs.mkdirSync(outputRoot, { recursive: true });
    let total = 0;
    let fileCount = 0;
    const writes = [];

    const busboy = Busboy({
      headers: req.headers,
      limits: { fileSize: maxBytes, files: 100000, fields: 50 },
      preservePath: true,
    });

    busboy.on('file', (_field, stream, info) => {
      const relative = sanitizeRelative(info.filename);
      if (!relative) {
        stream.resume();
        return;
      }
      const target = safeJoin(sourceRoot, relative);
      if (!target) {
        stream.resume();
        return;
      }
      fileCount += 1;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const output = fs.createWriteStream(target);
      stream.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          stream.unpipe(output);
          output.destroy(new Error('上传超过大小限制'));
          req.destroy();
        }
      });
      stream.pipe(output);
      writes.push(new Promise((resolve, reject) => {
        stream.on('limit', () => reject(new Error('单个文件超过大小限制')));
        output.on('finish', resolve);
        output.on('error', reject);
        stream.on('error', reject);
      }));
    });

    busboy.on('error', (error) => {
      if (!res.headersSent) json(res, 400, { ok: false, error: String(error.message || error) });
    });

    busboy.on('finish', async () => {
      try {
        await Promise.all(writes);
        if (!fileCount) {
          return json(res, 400, { ok: false, error: '没有收到文件' });
        }
        const job = await this.engine.rpc('start_job', {
          mode: 'directory',
          source: sourceRoot,
          output: outputRoot,
          options: { includeArchives: true },
        }, 30000);
        this.uploadJobs.set(uploadId, {
          id: uploadId,
          jobId: job.job.id,
          base,
          sourceRoot,
          outputRoot,
          createdAt: Date.now(),
          fileCount,
          bytes: total,
          downloaded: false,
        });
        return json(res, 200, {
          ok: true,
          uploadId,
          jobId: job.job.id,
          fileCount,
          bytes: total,
          statusUrl: `/api/upload/${uploadId}/status`,
        });
      } catch (error) {
        try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
        return json(res, 400, { ok: false, error: String(error.message || error) });
      }
    });

    req.pipe(busboy);
  }

  async jobState(jobId) {
    const state = await this.engine.rpc('get_state', {}, 20000);
    if (state.activeJob && state.activeJob.id === jobId) return state.activeJob;
    return (state.history || []).find((item) => item.id === jobId) || null;
  }

  async uploadStatus(req, res, uploadId) {
    const item = this.uploadJobs.get(uploadId);
    if (!item) return json(res, 404, { ok: false, error: '上传任务不存在或已清理' });
    const job = await this.jobState(item.jobId);
    const done = job && ['completed', 'error', 'cancelled'].includes(job.state);
    json(res, 200, {
      ok: true,
      uploadId,
      job: job || { id: item.jobId, state: 'queued' },
      downloaded: item.downloaded,
      downloadUrl: done && job.state === 'completed' ? `/api/upload/${uploadId}/download` : '',
      fileCount: item.fileCount,
      bytes: item.bytes,
    });
  }

  async uploadDownload(req, res, uploadId, url) {
    const item = this.uploadJobs.get(uploadId);
    if (!item) return json(res, 404, { ok: false, error: '上传任务不存在或已清理' });
    const job = await this.jobState(item.jobId);
    if (!job || job.state !== 'completed') return json(res, 409, { ok: false, error: '任务尚未完成' });
    const config = this.getConfig() || {};
    const seven = config.resolved7z || config.archiveTool;
    if (!seven || !fs.existsSync(seven)) return json(res, 500, { ok: false, error: '7-Zip 未就绪，无法生成下载包' });
    const zipPath = path.join(item.base, `FileUpdate-${uploadId}.zip`);
    if (!fs.existsSync(zipPath)) {
      await new Promise((resolve, reject) => {
        const child = spawn(seven, ['a', '-tzip', '-mx0', '-y', zipPath, '.'], {
          cwd: item.outputRoot,
          windowsHide: true,
        });
        let stderr = '';
        child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
        child.on('error', reject);
        child.on('exit', (code) => {
          if (code === 0 || code === 1) resolve();
          else reject(new Error(stderr || `7-Zip 退出码 ${code}`));
        });
      });
    }
    item.downloaded = true;
    const stat = fs.statSync(zipPath);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="FileUpdate-${uploadId}.zip"`,
      'Content-Length': stat.size,
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(zipPath).pipe(res);
  }

  cleanupUploads() {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const root = this.uploadRoot();
    if (!fs.existsSync(root)) return;
    for (const name of fs.readdirSync(root)) {
      const child = path.join(root, name);
      try {
        const stat = fs.statSync(child);
        if (stat.isDirectory() && stat.mtimeMs < cutoff) {
          fs.rmSync(child, { recursive: true, force: true });
          this.uploadJobs.delete(name);
        }
      } catch {
        // ignore
      }
    }
  }
}

module.exports = { WebServer };
