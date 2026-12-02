'use strict';

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const fileCount = Math.max(1, Number(process.argv[2]) || 2);
const sizeMb = Math.max(16, Number(process.argv[3]) || 1024);
const root = path.resolve(__dirname, '..');
const base = path.join(root, 'test', 'bench');
const source = path.join(base, 'source');
const output = path.join(base, 'output');
const dataDir = path.join(base, 'data');
const enginePath = path.join(root, 'engine', 'build', 'FileUpdateCore.exe');

if (!fs.existsSync(enginePath)) {
  console.error(`引擎不存在：${enginePath}\n请先运行 npm run build:engine`);
  process.exit(1);
}
fs.rmSync(base, { recursive: true, force: true });
fs.mkdirSync(source, { recursive: true });
fs.mkdirSync(output, { recursive: true });
console.log(`生成 ${fileCount} 个文件，每个 ${sizeMb} MB ...`);
const chunk = crypto.randomBytes(1024 * 1024);
for (let index = 0; index < fileCount; index += 1) {
  const file = fs.openSync(path.join(source, `bench-${index}.bin`), 'w');
  for (let mb = 0; mb < sizeMb; mb += 1) fs.writeSync(file, chunk);
  fs.closeSync(file);
}

const child = spawn(enginePath, ['--data-dir', dataDir], {
  cwd: root,
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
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
child.stderr.on('data', (chunkData) => process.stderr.write(chunkData));
const rpc = (cmd, extra = {}, timeout = 3600000) => {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout: ${cmd}`));
    }, timeout);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ id, cmd, ...extra }) + '\n');
  });
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  await rpc('get_state', {}, 30000);
  await rpc('update_config', {
    config: {
      sourceDir: source,
      outputDir: output,
      includeArchives: false,
      fileWorkers: 8,
      archiveWorkers: 1,
      preserveTimestamps: true,
      skipExisting: true,
    },
  }, 30000);
  const started = Date.now();
  const result = await rpc('start_job', {
    mode: 'directory',
    source,
    output,
    resetResume: true,
    options: { includeArchives: false },
  }, 30000);
  const jobId = result.job.id;
  let final = null;
  while (!final) {
    await sleep(1000);
    const state = await rpc('get_state');
    final = (state.history || []).find((item) => item.id === jobId) || null;
    if (!final && state.activeJob) {
      const elapsed = (Date.now() - started) / 1000;
      console.log(`进度 ${state.activeJob.percent.toFixed(1)}% · ${state.activeJob.speedText} · ${elapsed.toFixed(0)}s`);
    }
  }
  const elapsedMs = Date.now() - started;
  const bytes = final.bytesDone || 0;
  console.log('----------------------------------------');
  console.log(`状态：${final.state}`);
  console.log(`文件：${final.completedFiles}/${final.discovered}，失败：${final.failed}`);
  console.log(`数据：${(bytes / (1024 ** 3)).toFixed(2)} GB`);
  console.log(`耗时：${(elapsedMs / 1000).toFixed(2)} 秒`);
  console.log(`吞吐：${(bytes / (1024 ** 2) / (elapsedMs / 1000)).toFixed(1)} MB/s`);
  console.log(`输出目录：${output}`);
  await rpc('shutdown', {}, 5000).catch(() => {});
  child.kill();
})().catch(async (error) => {
  console.error(error);
  try { await rpc('shutdown', {}, 3000); } catch { /* ignore */ }
  child.kill();
  process.exitCode = 1;
});
