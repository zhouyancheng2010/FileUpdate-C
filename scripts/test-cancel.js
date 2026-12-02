'use strict';

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const root = path.resolve(__dirname, '..');
const runtime = path.join(root, 'test', 'runtime', 'cancel');
const dataDir = path.join(runtime, 'data');
const source = path.join(runtime, 'source');
const enginePath = path.join(root, 'engine', 'build', 'FileUpdateCore.exe');

fs.rmSync(runtime, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(source, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
  autoStartWatch: false,
  autoStartWatchConfigured: true,
  webEnabled: false,
  minFreeSpaceMb: 0,
}), 'utf8');
const file = path.join(source, 'cancel.bin');
fs.writeFileSync(file, crypto.randomBytes(256 * 1024 * 1024));

const child = spawn(enginePath, ['--data-dir', dataDir], { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
let nextId = 1;
const pending = new Map();
readline.createInterface({ input: child.stdout }).on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.type !== 'response') return;
  const item = pending.get(message.id);
  if (!item) return;
  clearTimeout(item.timer);
  pending.delete(message.id);
  if (message.ok) item.resolve(message.data);
  else item.reject(new Error(message.error || 'engine error'));
});
function rpc(cmd, extra = {}, timeoutMs = 120000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('timeout: ' + cmd)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ id, cmd, ...extra }) + '\n');
  });
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  const started = await rpc('start_job', { mode: 'inplace', source: file });
  await sleep(20);
  const cancel = await rpc('cancel_job', { jobId: started.job.id });
  let state = null;
  for (let index = 0; index < 100; index += 1) {
    await sleep(200);
    const current = await rpc('get_state');
    state = (current.history || []).find((item) => item.id === started.job.id);
    if (state) break;
  }
  child.kill();
  if (!state || state.state !== 'cancelled') throw new Error('cancel state=' + JSON.stringify(state));
  if (!fs.existsSync(file)) throw new Error('source file missing after cancel');
  console.log('CANCEL TEST PASSED');
  console.log(JSON.stringify({ cancel, state: state.state, sourceExists: true }, null, 2));
})().catch((error) => {
  console.error('CANCEL TEST FAILED:', error.message);
  child.kill();
  process.exitCode = 1;
});
