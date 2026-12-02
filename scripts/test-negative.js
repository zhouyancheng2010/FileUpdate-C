'use strict';

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const root = path.resolve(__dirname, '..');
const runtime = path.join(root, 'test', 'runtime', 'negative');
const dataDir = path.join(runtime, 'data');
const source = path.join(runtime, 'source');
const enginePath = path.join(root, 'engine', 'build', 'FileUpdateCore.exe');

function makeEngine(data, config) {
  fs.rmSync(data, { recursive: true, force: true });
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ autoStartWatch: false, webEnabled: false, ...config }), 'utf8');
  const child = spawn(enginePath, ['--data-dir', data], { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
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
  const rpc = (cmd, extra = {}, timeoutMs = 120000) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('timeout: ' + cmd)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, cmd, ...extra }) + '\n');
    });
  };
  return { child, rpc };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  fs.rmSync(runtime, { recursive: true, force: true });
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'one.txt'), 'disk test', 'utf8');

  const disk = makeEngine(path.join(runtime, 'data-disk'), { minFreeSpaceMb: 102400 });
  let diskRejected = false;
  try {
    await disk.rpc('start_job', {
      mode: 'directory',
      source,
      output: 'C:\\Users\\Administrator\\Documents\\FileUpdate-Disk-Test',
    });
  } catch (error) {
    diskRejected = /空间|磁盘|free/i.test(error.message);
  }
  disk.child.kill();
  await sleep(400);
  if (!diskRejected) throw new Error('disk space guard did not reject low-space output');
  console.log('DISK GUARD PASSED');

  const big = path.join(source, 'cancel.bin');
  fs.writeFileSync(big, crypto.randomBytes(256 * 1024 * 1024));
  const cancel = makeEngine(path.join(runtime, 'data-cancel'), { minFreeSpaceMb: 0 });
  const started = await cancel.rpc('start_job', { mode: 'inplace', source: path.join(source, 'cancel.bin') });
  await sleep(80);
  await cancel.rpc('cancel_job', { jobId: started.job.id });
  let state = null;
  for (let index = 0; index < 80; index += 1) {
    await sleep(250);
    const current = await cancel.rpc('get_state');
    state = (current.history || []).find((item) => item.id === started.job.id);
    if (state) break;
  }
  cancel.child.kill();
  if (!state || state.state !== 'cancelled') throw new Error('cancel state=' + JSON.stringify(state));
  if (!fs.existsSync(big)) throw new Error('source file lost after cancel');
  console.log('CANCEL TEST PASSED');
  console.log('NEGATIVE TESTS PASSED');
})().catch((error) => {
  console.error('NEGATIVE TESTS FAILED:', error.message);
  process.exitCode = 1;
});
