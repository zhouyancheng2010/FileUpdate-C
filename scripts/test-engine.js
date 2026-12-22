'use strict';
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const root = path.resolve(__dirname, '..');
const runtime = path.join(root, 'test', 'runtime');
const enginePath = path.join(root, 'engine', 'build', 'FileUpdateCore.exe');
const dataDir = path.join(runtime, 'data');
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ autoStartWatch: false, webEnabled: false }), 'utf8');

const child = spawn(enginePath, ['--data-dir', dataDir], {
  cwd: root,
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
});

let nextId = 1;
const pending = new Map();
const events = [];
const logs = [];
let readyResolve;
const ready = new Promise((resolve) => { readyResolve = resolve; });

function rpc(cmd, extra = {}, timeoutMs = 180000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`RPC timeout: ${cmd}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ id, cmd, ...extra }) + '\n');
  });
}

readline.createInterface({ input: child.stdout }).on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { console.error('BAD LINE', line); return; }
  if (message.type === 'event') {
    events.push(message);
    if (message.event === 'ready') readyResolve(message.data);
    if (message.event === 'log') {
      logs.push(message.data);
      if (message.data.level === 'error') console.log(`[engine:error] ${message.data.message}`);
    }
    return;
  }
  if (message.type === 'response') {
    const item = pending.get(message.id);
    if (!item) return;
    clearTimeout(item.timer);
    pending.delete(message.id);
    if (message.ok) item.resolve(message.data);
    else item.reject(new Error(message.error));
  }
});

child.stderr.on('data', (data) => process.stderr.write(`[engine stderr] ${data}`));

function assert(condition, message) {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

async function waitForJob(id, timeoutMs = 180000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const state = await rpc('get_state');
    if (state.activeJob && state.activeJob.id === id) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      continue;
    }
    const item = (state.history || []).find((entry) => entry.id === id);
    if (item) return item;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`job timeout: ${id}`);
}

async function main() {
  await Promise.race([ready, new Promise((_, reject) => setTimeout(() => reject(new Error('engine ready timeout')), 10000))]);
  console.log('engine ready');
  try { await rpc('stop_watch'); } catch { /* 默认自动监控可能已启动 */ }

  const source = path.join(runtime, 'source');
  const output = path.join(runtime, 'output');
  fs.rmSync(source, { recursive: true, force: true });
  fs.rmSync(output, { recursive: true, force: true });
  fs.mkdirSync(path.join(source, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(source, 'hello.txt'), 'Hello FileUpdate', 'utf8');
  fs.writeFileSync(path.join(source, 'nested', 'data.json'), '{"engine":"c++"}', 'utf8');
  fs.writeFileSync(path.join(source, '中文文件名.txt'), '中文内容', 'utf8');
  fs.writeFileSync(path.join(source, 'empty.txt'), '');
  const archiveSource = path.join(runtime, 'archive-fixture');
  fs.rmSync(archiveSource, { recursive: true, force: true });
  fs.mkdirSync(path.join(archiveSource, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(archiveSource, 'readme.md'), '# Archive Test', 'utf8');
  fs.writeFileSync(path.join(archiveSource, 'sub', 'a.txt'), 'inner content', 'utf8');
  fs.writeFileSync(path.join(archiveSource, '中文.txt'), '压缩包内中文', 'utf8');
  const sevenForFixture = path.join(root, 'engine', 'tools', '7z.exe');
  require('child_process').execFileSync(
    sevenForFixture,
    ['a', '-tzip', '-mx0', '-y', path.join(source, 'demo.zip'), '.'],
    { cwd: archiveSource, stdio: 'ignore' },
  );
  const largeFile = path.join(source, 'large-regression.bin');
  fs.writeFileSync(largeFile, Buffer.alloc((8 * 1024 * 1024) + 1, 0x5A));
  fs.rmSync(output, { recursive: true, force: true });

  await rpc('update_config', {
    config: {
      sourceDir: source,
      outputDir: output,
      autoStartWatch: false,
      includeArchives: true,
      preserveTimestamps: true,
      skipExisting: true,
      fileWorkers: 4,
      archiveWorkers: 1,
      logDebug: false,
    },
  });

  let response = await rpc('start_job', { mode: 'directory', source, output });
  let job = await waitForJob(response.job.id);
  console.log('directory job', job.state, job.completedFiles, job.skipped, job.failed, job.message);
  assert(job.state === 'completed', 'directory job completed');
  assert(job.failed === 0, 'no directory failures');
  assert(fs.readFileSync(path.join(output, 'hello.txt'), 'utf8').includes('Hello FileUpdate'), 'text copied');
  assert(fs.readFileSync(path.join(output, 'nested', 'data.json'), 'utf8').includes('c++'), 'nested copied');
  assert(fs.readFileSync(path.join(output, '中文文件名.txt'), 'utf8').includes('中文内容'), 'unicode copied');
  assert(fs.statSync(path.join(output, 'empty.txt')).size === 0, 'empty file copied');
  assert(fs.statSync(path.join(output, 'demo.zip')).size > 0, 'archive output exists');
  const sourceHash = crypto.createHash('sha256').update(fs.readFileSync(largeFile)).digest('hex');
  const outputHash = crypto.createHash('sha256')
    .update(fs.readFileSync(path.join(output, 'large-regression.bin'))).digest('hex');
  assert(sourceHash === outputHash, 'large file copied without corruption');

  const verify = path.join(runtime, 'verify');
  fs.rmSync(verify, { recursive: true, force: true });
  const seven = path.join(root, 'engine', 'tools', '7z.exe');
  require('child_process').execFileSync(seven, ['x', '-y', `-o${verify}`, path.join(output, 'demo.zip')], { stdio: 'ignore' });
  assert(fs.readFileSync(path.join(verify, 'readme.md'), 'utf8').includes('# Archive Test'), 'archive content');
  assert(fs.readFileSync(path.join(verify, 'sub', 'a.txt'), 'utf8').includes('inner content'), 'archive nested content');
  assert(fs.readFileSync(path.join(verify, '中文.txt'), 'utf8').includes('压缩包内中文'), 'archive unicode content');

  response = await rpc('start_job', { mode: 'directory', source, output });
  job = await waitForJob(response.job.id);
  console.log('second directory job', job.state, job.completedFiles, job.skipped, job.failed);
  assert(job.state === 'completed', 'second directory job completed');
  assert(job.skipped >= 4, 'second run skipped existing files');

  // ACL 继承回归：目标目录只带“仅子文件夹和文件”的 ACE（INHERIT_ONLY）。
  // 旧代码把 INHERIT_ONLY 当成不可继承，整盘输出都会报“恢复目标目录继承权限失败”；
  // 这里验证告警不再出现，且输出文件确实继承了该目录的 Everyone ACE。
  const aclSource = path.join(runtime, 'acl-source');
  const aclOutput = path.join(runtime, 'acl-output');
  fs.rmSync(aclSource, { recursive: true, force: true });
  fs.rmSync(aclOutput, { recursive: true, force: true });
  fs.mkdirSync(aclSource, { recursive: true });
  fs.mkdirSync(aclOutput, { recursive: true });
  fs.writeFileSync(path.join(aclSource, 'acl.txt'), 'acl content', 'utf8');
  const icacls = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
  require('child_process').execFileSync(icacls, [
    aclOutput, '/inheritance:r',
    '/grant', '*S-1-1-0:(OI)(CI)(IO)(M)',
    '/grant', '*S-1-5-32-544:(F)',
    '/grant', '*S-1-5-18:(F)',
  ], { stdio: 'ignore' });
  const aclWarnBefore = logs.filter((entry) => /恢复目标目录继承权限失败/.test(entry.message || '')).length;
  response = await rpc('start_job', { mode: 'directory', source: aclSource, output: aclOutput });
  job = await waitForJob(response.job.id);
  console.log('acl directory job', job.state, job.completedFiles, job.failed);
  assert(job.state === 'completed', 'acl directory job completed');
  assert(fs.readFileSync(path.join(aclOutput, 'acl.txt'), 'utf8').includes('acl content'), 'acl file copied');
  const aclWarnAfter = logs.filter((entry) => /恢复目标目录继承权限失败/.test(entry.message || '')).length;
  assert(aclWarnAfter === aclWarnBefore, 'no ACL inheritance warning for INHERIT_ONLY directory');
  const aclSids = require('child_process').execFileSync('powershell.exe', [
    '-NoProfile', '-Command',
    `((Get-Acl -LiteralPath '${path.join(aclOutput, 'acl.txt')}').Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }) -join ','`,
  ], { encoding: 'utf8' });
  assert(aclSids.includes('S-1-1-0'), 'output file inherits Everyone ACE from INHERIT_ONLY directory: ' + aclSids.trim());

  const inplaceFile = path.join(runtime, 'inplace', 'inplace.txt');
  fs.mkdirSync(path.dirname(inplaceFile), { recursive: true });
  fs.writeFileSync(inplaceFile, 'inplace content', 'utf8');
  response = await rpc('start_job', { mode: 'inplace', source: inplaceFile });
  job = await waitForJob(response.job.id);
  console.log('inplace job', job.state, job.completedFiles, job.failed, job.message);
  assert(job.state === 'completed', 'inplace job completed');
  assert(fs.statSync(inplaceFile).size > 0, 'inplace file preserved');
  // 中转文件不能留在用户目录里（否则打开“显示隐藏文件”会看到多出一个文件）。
  const inplaceLeftovers = fs.readdirSync(path.dirname(inplaceFile))
    .filter((name) => name.startsWith('.fu-') || name.endsWith('.fu-tmp'));
  assert(inplaceLeftovers.length === 0, 'no temp file left next to inplace source: ' + inplaceLeftovers.join(', '));

  const inplaceArchiveDir = path.join(runtime, 'inplace-archive');
  fs.rmSync(inplaceArchiveDir, { recursive: true, force: true });
  fs.mkdirSync(inplaceArchiveDir, { recursive: true });
  const inplaceArchive = path.join(inplaceArchiveDir, 'archive.zip');
  fs.copyFileSync(path.join(source, 'demo.zip'), inplaceArchive);
  response = await rpc('start_job', { mode: 'inplace', source: inplaceArchiveDir });
  job = await waitForJob(response.job.id);
  console.log('inplace archive job', job.state, job.completedFiles, job.failed, job.message);
  assert(job.state === 'completed', 'inplace archive completed');
  assert(fs.existsSync(inplaceArchive), 'inplace archive preserved');
  const archiveVerify = path.join(runtime, 'inplace-archive-verify');
  fs.rmSync(archiveVerify, { recursive: true, force: true });
  require('child_process').execFileSync(seven, ['x', '-y', `-o${archiveVerify}`, inplaceArchive], { stdio: 'ignore' });
  assert(fs.readFileSync(path.join(archiveVerify, 'readme.md'), 'utf8').includes('# Archive Test'), 'inplace archive content');

  const watchSource = path.join(runtime, 'watch-src');
  const watchOutput = path.join(runtime, 'watch-out');
  fs.rmSync(watchSource, { recursive: true, force: true });
  fs.mkdirSync(watchSource, { recursive: true });
  fs.writeFileSync(path.join(watchSource, 'initial.txt'), 'watch initial', 'utf8');
  fs.rmSync(watchOutput, { recursive: true, force: true });
  response = await rpc('start_watch', { source: watchSource, output: watchOutput, scanOnStart: true });
  const watchId = response.job.id;
  const watchDeadline = Date.now() + 30000;
  while (Date.now() < watchDeadline && !fs.existsSync(path.join(watchOutput, 'initial.txt'))) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert(fs.existsSync(path.join(watchOutput, 'initial.txt')), 'watch initial scan');
  fs.writeFileSync(path.join(watchSource, 'new-file.txt'), 'watch new file', 'utf8');
  const newDeadline = Date.now() + 30000;
  while (Date.now() < newDeadline && !fs.existsSync(path.join(watchOutput, 'new-file.txt'))) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert(fs.existsSync(path.join(watchOutput, 'new-file.txt')), 'watch new file');
  const stopResult = await rpc('stop_watch');
  assert(stopResult.stopped === true, 'watch stopped');
  assert(!fs.existsSync(path.join(watchOutput, 'engine.log')), 'no log in output');

  const errorLogs = logs.filter((entry) => entry.level === 'error');
  if (errorLogs.length) console.log('error logs:', errorLogs.slice(-10));
  console.log('ALL TESTS PASSED');
  await rpc('shutdown').catch(() => {});
}

main().catch(async (error) => {
  console.error(error.stack || error);
  console.error('recent logs:', logs.slice(-30));
  try { await rpc('shutdown', {}, 3000); } catch {}
  process.exitCode = 1;
}).finally(() => {
  fs.rmSync(path.join(runtime, 'source', 'large-regression.bin'), { force: true });
  setTimeout(() => {
    try { child.kill(); } catch {}
  }, 1000);
});
