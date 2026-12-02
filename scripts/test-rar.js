'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const root = path.resolve(__dirname, '..');
const runtime = path.join(root, 'test', 'runtime');
const source = path.join(runtime, 'rar-source');
const output = path.join(runtime, 'rar-output');
const verify = path.join(runtime, 'rar-verify');
const dataDir = path.join(runtime, 'rar-data');
const rarTool = path.join(root, 'engine', 'tools', 'Rar.exe');
const seven = path.join(root, 'engine', 'tools', '7z.exe');
const enginePath = path.join(root, 'engine', 'build', 'FileUpdateCore.exe');

for (const dir of [source, output, verify]) fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ autoStartWatch: false, webEnabled: false }), 'utf8');
fs.mkdirSync(path.join(source, 'work', 'sub'), { recursive: true });
fs.mkdirSync(path.join(source, 'work', 'empty'), { recursive: true });
fs.writeFileSync(path.join(source, 'work', 'hello.txt'), 'RAR 中文内容', 'utf8');
fs.writeFileSync(path.join(source, 'work', 'sub', 'data.json'), '{"rar":true}', 'utf8');

if (!fs.existsSync(rarTool)) {
  console.error('内置 Rar.exe 缺失');
  process.exit(1);
}
const rarPath = path.join(source, 'sample.rar');
execFileSync(rarTool, ['a', '-m0', '-r', '-y', '-ep1', rarPath, '*'], {
  cwd: path.join(source, 'work'),
  stdio: 'ignore',
});
fs.rmSync(path.join(source, 'work'), { recursive: true, force: true });
if (!fs.existsSync(rarPath)) {
  console.error('RAR 测试样本创建失败');
  process.exit(1);
}
console.log('RAR source:', fs.statSync(rarPath).size, 'bytes');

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
child.stderr.on('data', (chunk) => process.stderr.write(chunk));
const rpc = (cmd, extra = {}, timeout = 120000) => {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout: ${cmd}`)); }, timeout);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ id, cmd, ...extra }) + '\n');
  });
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  await rpc('get_state');
  try { await rpc('stop_watch'); } catch { /* 默认自动监控可能已启动 */ }
  await rpc('update_config', { config: { autoStartWatch: false } });
  const config = await rpc('get_config');
  console.log('detected RAR tool:', config.resolvedRar);
  if (!config.resolvedRar || !config.resolvedRar.toLowerCase().endsWith('rar.exe')) {
    throw new Error('未检测到内置 Rar.exe');
  }
  if (path.normalize(config.resolvedRar) !== path.normalize(rarTool)) {
    throw new Error(`RAR 工具没有优先使用内置版本：${config.resolvedRar}`);
  }
  const submitted = await rpc('start_job', {
    mode: 'directory',
    source,
    output,
    resetResume: true,
    options: { includeArchives: true },
  });
  let final = null;
  for (let index = 0; index < 240; index += 1) {
    await sleep(500);
    const state = await rpc('get_state');
    final = (state.history || []).find((item) => item.id === submitted.job.id) || null;
    if (final) break;
  }
  if (!final) throw new Error('RAR 任务超时');
  console.log('job:', final.state, 'completed:', final.completedFiles, 'failed:', final.failed);
  if (final.state !== 'completed' || final.failed) throw new Error('RAR 任务失败');
  const outputRar = path.join(output, 'sample.rar');
  if (!fs.existsSync(outputRar)) throw new Error('没有生成 RAR 输出');
  execFileSync(seven, ['x', '-y', `-o${verify}`, outputRar], { stdio: 'ignore' });
  if (!fs.readFileSync(path.join(verify, 'hello.txt'), 'utf8').includes('RAR 中文内容')) {
    throw new Error('RAR 内容校验失败');
  }
  if (!fs.existsSync(path.join(verify, 'empty'))) throw new Error('空目录未保留');
  console.log('output RAR:', fs.statSync(outputRar).size, 'bytes');
  console.log('RAR TESTS PASSED');
  await rpc('shutdown').catch(() => {});
  child.kill();
})().catch(async (error) => {
  console.error(error);
  try { await rpc('shutdown', {}, 3000); } catch { /* ignore */ }
  child.kill();
  process.exitCode = 1;
});
