'use strict';

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const root = path.resolve(__dirname, '..');
const runtime = path.join(root, 'test', 'runtime', 'edge');
const dataDir = path.join(runtime, 'data');
const source = path.join(runtime, 'source');
const output = path.join(runtime, 'output');
const enginePath = path.join(root, 'engine', 'build', 'FileUpdateCore.exe');

fs.rmSync(runtime, { recursive: true, force: true });
fs.mkdirSync(source, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ autoStartWatch: false, autoStartWatchConfigured: true, webEnabled: false, retryCount: 0 }), 'utf8');

fs.writeFileSync(path.join(source, 'empty.txt'), '');
fs.writeFileSync(path.join(source, '中文 空格.txt'), '中文内容', 'utf8');
fs.writeFileSync(path.join(source, 'corrupt.zip'), Buffer.from('this is not a zip file', 'utf8'));
fs.writeFileSync(path.join(source, 'corrupt.rar'), Buffer.from('this is not a rar file', 'utf8'));
fs.writeFileSync(path.join(source, 'corrupt.7z'), Buffer.from('this is not a 7z file', 'utf8'));
const random = crypto.randomBytes(8 * 1024 * 1024);
fs.writeFileSync(path.join(source, 'large.bin'), random);
let longDir = source;
for (let index = 0; index < 12; index += 1) {
  longDir = path.join(longDir, 'deep_' + String(index).padStart(2, '0') + '_' + 'x'.repeat(18));
}
fs.mkdirSync(longDir, { recursive: true });
fs.writeFileSync(path.join(longDir, '长路径文件.txt'), 'long path', 'utf8');

const child = spawn(enginePath, ['--data-dir', dataDir], {
  cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
});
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
  else item.reject(new Error(message.error));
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
  let response = await rpc('start_job', { mode: 'directory', source, output, options: { includeArchives: true } });
  let job = null;
  for (let index = 0; index < 120; index += 1) {
    await sleep(250);
    const state = await rpc('get_state');
    job = (state.history || []).find((item) => item.id === response.job.id);
    if (job) break;
  }
  if (!job) throw new Error('edge job not finished');
  if (job.state !== 'completed' && job.state !== 'completed_with_warnings') {
    throw new Error('edge job state=' + job.state + ' message=' + job.message);
  }
  if (!fs.existsSync(path.join(output, 'empty.txt'))) throw new Error('empty file missing');
  if (fs.readFileSync(path.join(output, '中文 空格.txt'), 'utf8') !== '中文内容') throw new Error('unicode content mismatch');
  if (fs.statSync(path.join(output, 'large.bin')).size !== random.length) throw new Error('large size mismatch');
  const longOut = path.join(output, path.relative(source, longDir), '长路径文件.txt');
  if (!fs.existsSync(longOut)) throw new Error('long path missing: ' + longOut);
  console.log('EDGE TESTS PASSED');
  console.log(JSON.stringify({ state: job.state, completed: job.completedFiles, failed: job.failed, warnings: job.warnings, longOut }, null, 2));
  child.stdin.end();
  setTimeout(() => child.kill(), 300);
})().catch((error) => {
  console.error('EDGE TESTS FAILED:', error.message);
  child.kill();
  process.exitCode = 1;
});
