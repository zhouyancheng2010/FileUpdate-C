'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');
const readline = require('readline');

const root = path.resolve(__dirname, '..');
const service = path.join(root, 'engine', 'build', 'FileUpdateService.exe');
const pipePath = '\\\\.\\pipe\\FileUpdateControl';
const dataDir = path.join(root, 'test', 'service-data');
const source = path.join(root, 'test', 'service-source');
const output = path.join(root, 'test', 'service-output');
for (const dir of [dataDir, source, output]) fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ autoStartWatch: false, webEnabled: false }), 'utf8');
fs.mkdirSync(source, { recursive: true });
fs.writeFileSync(path.join(source, 'hello.txt'), 'service pipe test', 'utf8');

const child = spawn(service, ['--console', '--data-dir', dataDir], {
  cwd: root,
  windowsHide: true,
  stdio: 'ignore',
});

let socket = null;
let nextId = 1;
const pending = new Map();

function connect() {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(pipePath);
    client.setNoDelay(true);
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error('pipe connect timeout'));
    }, 1000);
    client.once('connect', () => {
      clearTimeout(timer);
      socket = client;
      readline.createInterface({ input: client }).on('line', (line) => {
        if (!line.trim()) return;
        let message;
        try { message = JSON.parse(line); } catch { return; }
        if (message.type === 'response') {
          const item = pending.get(message.id);
          if (!item) return;
          clearTimeout(item.timer);
          pending.delete(message.id);
          if (message.ok) item.resolve(message.data);
          else item.reject(new Error(message.error));
        }
      });
      resolve();
    });
    client.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function rpc(cmd, extra = {}, timeout = 30000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout: ${cmd}`));
    }, timeout);
    pending.set(id, { resolve, reject, timer });
    socket.write(JSON.stringify({ id, cmd, ...extra }) + '\n');
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  let connected = false;
  for (let index = 0; index < 20 && !connected; index += 1) {
    await sleep(250);
    try {
      await connect();
      connected = true;
    } catch {
      // retry
    }
  }
  if (!connected) throw new Error('service pipe not available');
  console.log('service pipe connected');
  const initial = await rpc('get_state');
  console.log('service data:', initial.engine.dataDir);
  await rpc('update_config', {
    config: {
      sourceDir: source,
      outputDir: output,
      includeArchives: true,
      autoStartWatch: false,
    },
  });
  try { await rpc('stop_watch'); } catch { /* 服务启动时可能已自动监控 */ }
  const started = await rpc('start_watch', { source, output, scanOnStart: true });
  console.log('watch:', started.job.id, started.job.state);
  fs.writeFileSync(path.join(source, 'new-file.txt'), 'new file via service', 'utf8');
  let ok = false;
  for (let index = 0; index < 40; index += 1) {
    await sleep(500);
    if (fs.existsSync(path.join(output, 'new-file.txt')) &&
        fs.existsSync(path.join(output, 'hello.txt'))) {
      ok = true;
      break;
    }
  }
  console.log('files processed:', ok);
  const stopped = await rpc('stop_watch');
  console.log('watch stopped:', stopped.stopped);
  const state = await rpc('get_state');
  console.log('history:', (state.history || []).length);
  socket.end();
  child.kill();
  if (!ok) throw new Error('service did not process file');
  console.log('SERVICE TESTS PASSED');
})().catch((error) => {
  console.error(error);
  try { if (socket) socket.end(); } catch { /* ignore */ }
  child.kill();
  process.exitCode = 1;
});
