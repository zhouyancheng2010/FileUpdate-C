'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const root = path.resolve(__dirname, '..');
const source = process.env.FU_REAL_SOURCE || 'I:\\桌面\\Source_File';
const output = process.env.FU_REAL_OUTPUT || path.join(root, 'test', 'real-output');
const dataDir = process.env.FU_REAL_DATA || path.join(root, 'test', 'real-data');
const enginePath = process.env.FU_ENGINE_PATH || path.join(root, 'engine', 'build', 'FileUpdateCore.exe');
const seven = path.join(root, 'engine', 'tools', '7z.exe');

if (!fs.existsSync(source)) {
  console.error(`源目录不存在：${source}`);
  process.exit(1);
}
fs.rmSync(output, { recursive: true, force: true });
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ autoStartWatch: false, webEnabled: false }), 'utf8');

function walk(dir, result = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, result);
    else result.push(full);
  }
  return result;
}
const sourceFiles = walk(source);
const sourceBytes = sourceFiles.reduce((sum, file) => sum + fs.statSync(file).size, 0);
console.log(`source: ${sourceFiles.length} files, ${(sourceBytes / (1024 ** 3)).toFixed(2)} GB`);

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
const rpc = (cmd, extra = {}, timeout = 3600000) => {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout: ${cmd}`)); }, timeout);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ id, cmd, ...extra }) + '\n');
  });
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  try { await rpc('stop_watch'); } catch { /* 默认自动监控可能已启动 */ }
  const config = await rpc('get_config');
  console.log('7z:', config.resolved7z);
  console.log('RAR:', config.resolvedRar);
  await rpc('update_config', {
    config: {
      fileWorkers: 8,
      archiveWorkers: 2,
      includeArchives: true,
      autoStartWatch: false,
      logDebug: false,
      ...(process.env.FU_TRUSTED_READER === '0' ? { trustedReaderEnabled: false } : {}),
    },
  });
  const started = Date.now();
  const submitted = await rpc('start_job', {
    mode: 'directory',
    source,
    output,
    resetResume: true,
    options: { includeArchives: true },
  });
  console.log('job:', submitted.job.id);
  let final = null;
  let lastPrint = 0;
  while (!final) {
    await sleep(1000);
    const state = await rpc('get_state');
    if (state.activeJob && state.activeJob.id === submitted.job.id) {
      if (Date.now() - lastPrint > 5000) {
        lastPrint = Date.now();
        console.log(`progress ${state.activeJob.percent.toFixed(1)}% · ${state.activeJob.completedFiles}/${state.activeJob.discovered} · ${state.activeJob.speedText} · ${state.activeJob.stage}`);
      }
    } else {
      final = (state.history || []).find((item) => item.id === submitted.job.id) || null;
    }
  }
  const elapsed = Date.now() - started;
  console.log('--- result ---');
  console.log(`state=${final.state} files=${final.completedFiles}/${final.discovered} failed=${final.failed} skipped=${final.skipped}`);
  console.log(`bytes=${final.bytesDone} elapsed=${(elapsed / 1000).toFixed(1)}s speed=${(final.bytesDone / (1024 ** 2) / (elapsed / 1000)).toFixed(1)} MB/s`);
  if (final.message) console.log('message:', final.message);

  const outputFiles = walk(output);
  const outputBytes = outputFiles.reduce((sum, file) => sum + fs.statSync(file).size, 0);
  console.log(`output: ${outputFiles.length} files, ${(outputBytes / (1024 ** 2)).toFixed(1)} MB`);
  const sourceRelative = new Set(sourceFiles.map((file) => path.relative(source, file).toLowerCase()));
  const missing = outputFiles
    .map((file) => path.relative(output, file))
    .filter((file) => !sourceRelative.has(file.toLowerCase()) && !file.toLowerCase().endsWith('.zip'));
  console.log('unexpected output files:', missing.length);
  console.log('staging dir:', fs.existsSync(path.join(output, '.fileupdate-staging')));

  const pdfSource = sourceFiles.find((file) => file.toLowerCase().endsWith('.pdf'));
  const dxfSource = sourceFiles.find((file) => file.toLowerCase().endsWith('.dxf'));
  const stepSource = sourceFiles.find((file) => /\.(stp|step)$/i.test(file));
  for (const [label, file] of [['PDF', pdfSource], ['DXF', dxfSource], ['STEP', stepSource]]) {
    if (!file) continue;
    const relative = path.relative(source, file);
    const target = path.join(output, relative);
    if (!fs.existsSync(target)) {
      console.log(`${label}: MISSING ${relative}`);
      continue;
    }
    const srcHead = fs.readFileSync(file).subarray(0, 16);
    const dstHead = fs.readFileSync(target).subarray(0, 16);
    console.log(`${label}: ${relative}`);
    console.log(`  source=${srcHead.toString('hex')} ${JSON.stringify(srcHead.toString('latin1'))}`);
    console.log(`  output=${dstHead.toString('hex')} ${JSON.stringify(dstHead.toString('latin1'))}`);
  }

  const zips = outputFiles.filter((file) => file.toLowerCase().endsWith('.zip'));
  let badZips = 0;
  for (const zip of zips) {
    try {
      execFileSync(seven, ['t', zip], { stdio: 'ignore' });
    } catch {
      badZips += 1;
      console.log('broken zip:', zip);
    }
  }
  console.log(`zips=${zips.length} broken=${badZips}`);

  await rpc('shutdown').catch(() => {});
  child.kill();
  if (final.state !== 'completed' || final.failed > 0 || badZips > 0) process.exitCode = 2;
})().catch(async (error) => {
  console.error(error);
  try { await rpc('shutdown', {}, 3000); } catch { /* ignore */ }
  child.kill();
  process.exitCode = 1;
});
