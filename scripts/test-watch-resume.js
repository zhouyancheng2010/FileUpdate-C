'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const root = path.resolve(__dirname, '..');
const runtime = path.join(root, 'test', 'runtime', 'watch-resume');
const dataDir = path.join(runtime, 'data');
const sourceDir = path.join(runtime, 'source');
const outputDir = path.join(runtime, 'output');
const enginePath = path.join(root, 'engine', 'build', 'FileUpdateCore.exe');

fs.rmSync(runtime, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(sourceDir, { recursive: true });
fs.mkdirSync(outputDir, { recursive: true });
fs.writeFileSync(path.join(sourceDir, 'sample.txt'), 'watch resume test', 'utf8');
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
  autoStartWatch: true,
  autoStartWatchConfigured: true,
  sourceDir,
  outputDir,
  webEnabled: false,
  scanOnStart: true,
}), 'utf8');

const child = spawn(enginePath, ['--data-dir', dataDir], {
  cwd: root,
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
});

let nextId = 1;
const pending = new Map();
const events = [];
readline.createInterface({ input: child.stdout }).on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.type === 'event') events.push(message);
  if (message.type === 'response' && pending.has(message.id)) {
    const item = pending.get(message.id);
    pending.delete(message.id);
    clearTimeout(item.timer);
    if (message.ok) item.resolve(message.data);
    else item.reject(new Error(message.error || 'engine error'));
  }
});

function rpc(cmd, extra = {}, timeoutMs = 30000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('timeout: ' + cmd));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ id, cmd, ...extra }) + '\n');
  });
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

(async () => {
  for (let i = 0; i < 80; i += 1) {
    if (events.some((event) => event.event === 'ready')) break;
    await sleep(100);
  }
  let state = await rpc('get_state');
  if (!state.watch || !state.watch.running) throw new Error('initial watch is not running');

  const job = await rpc('start_job', {
    mode: 'inplace',
    source: path.join(sourceDir, 'sample.txt'),
    resetResume: true,
  }, 30000);
  if (!job.job || !job.job.id) throw new Error('job not accepted');

  for (let i = 0; i < 120; i += 1) {
    await sleep(250);
    const current = await rpc('get_state');
    const item = (current.history || []).find((entry) => entry.id === job.job.id);
    if (item && ['completed', 'error', 'cancelled'].includes(item.state)) break;
  }
  await sleep(1200);
  state = await rpc('get_state');
  if (!state.watch || !state.watch.running) {
    throw new Error('watch was not resumed after manual job');
  }
  console.log('WATCH RESUME TEST PASSED');
  child.stdin.end();
  setTimeout(() => child.kill(), 500);
})().catch(async (error) => {
  console.error('WATCH RESUME TEST FAILED:', error.message);
  child.kill();
  process.exitCode = 1;
});
