'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const root = path.resolve(__dirname, '..');
const runtime = path.join(root, 'test', 'runtime', 'restart-recovery');
const enginePath = path.join(root, 'engine', 'build', 'FileUpdateCore.exe');
const dataDir = path.join(runtime, 'data');
const source = path.join(runtime, 'source');
const output = path.join(runtime, 'output');
const descriptorPath = path.join(dataDir, 'active-job.json');
let runningEngine;

function assert(condition, message) {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

function startEngine() {
  const child = spawn(enginePath, ['--data-dir', dataDir], {
    cwd: root,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let nextId = 1;
  const pending = new Map();
  const events = [];
  let readyResolve;
  const ready = new Promise((resolve) => { readyResolve = resolve; });

  function rpc(cmd, extra = {}, timeoutMs = 30000) {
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
    const message = JSON.parse(line);
    if (message.type === 'event') {
      events.push(message);
      if (message.event === 'ready') readyResolve(message.data);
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
  return { child, events, ready, rpc };
}

async function waitForJob(engine, id, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await engine.rpc('get_state');
    const history = (state.history || []).find((entry) => entry.id === id);
    if (history) return history;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`job timeout: ${id}`);
}

async function stopEngine(engine) {
  try { await engine.rpc('shutdown', {}, 3000); } catch {}
  await new Promise((resolve) => {
    engine.child.once('exit', resolve);
    setTimeout(() => {
      try { engine.child.kill(); } catch {}
      resolve();
    }, 3000);
  });
}

async function main() {
  fs.rmSync(runtime, { recursive: true, force: true });
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'resume.txt'), 'restart recovery', 'utf8');

  const first = startEngine();
  runningEngine = first;
  await first.ready;
  await first.rpc('update_config', {
    config: {
      autoStartWatch: false,
      includeArchives: false,
      archiveNested: false,
      keepArchiveFolder: true,
    },
  });
  const submitted = await first.rpc('start_job', {
    mode: 'directory',
    source,
    output,
    resetResume: true,
    options: { includeArchives: false, keepArchiveFolder: true },
  });
  assert(fs.existsSync(descriptorPath), 'descriptor persisted before processing');
  const interruptedDescriptor = fs.readFileSync(descriptorPath, 'utf8');
  const descriptor = JSON.parse(interruptedDescriptor);
  assert(descriptor.mode === 'directory', 'descriptor mode');
  assert(descriptor.resetResume === true, 'descriptor reset-resume option');
  assert(descriptor.options.includeArchives === false, 'descriptor archive option');
  assert(descriptor.options.keepArchiveFolder === true, 'descriptor archive folder option');

  const initial = await waitForJob(first, submitted.job.id);
  assert(initial.state === 'completed', 'initial job completed');
  assert(!fs.existsSync(descriptorPath), 'descriptor removed after completion');
  await stopEngine(first);

  fs.writeFileSync(descriptorPath, interruptedDescriptor, 'utf8');
  const recovered = startEngine();
  runningEngine = recovered;
  await recovered.ready;
  const deadline = Date.now() + 30000;
  let resumed;
  let resumedId;
  while (Date.now() < deadline) {
    const state = await recovered.rpc('get_state');
    const recoveryEvent = recovered.events.find((event) => event.event === 'job' &&
      event.data.message === '正在恢复中断任务');
    if (recoveryEvent) resumedId = recoveryEvent.data.id;
    resumed = resumedId && (state.history || []).find((entry) => entry.id === resumedId);
    if (resumed) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert(resumed, 'interrupted descriptor submitted and processed');
  assert(resumed.state === 'completed', 'recovered job completed');
  assert(resumed.skipped >= 1, 'ResumeStore skipped completed file');
  assert(fs.readFileSync(path.join(output, 'resume.txt'), 'utf8') === 'restart recovery', 'recovered output');
  assert(!fs.existsSync(descriptorPath), 'descriptor removed after recovered completion');
  assert(recovered.events.some((event) => event.event === 'job' &&
    event.data.message === '正在恢复中断任务'), 'recovery job submitted after initialization');
  console.log('restart recovery', resumed.state, 'skipped', resumed.skipped);
  console.log('RESTART RECOVERY TEST PASSED');
  await stopEngine(recovered);
  runningEngine = undefined;
}

main().catch(async (error) => {
  console.error(error.stack || error);
  if (runningEngine) await stopEngine(runningEngine);
  process.exitCode = 1;
});
