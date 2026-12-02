'use strict';

const fs = require('fs');
const path = require('path');

const hours = Number(process.argv[2] || process.env.SOAK_HOURS || 24);
const base = process.env.FU_WEB_URL || 'http://127.0.0.1:980';
const configPath = process.env.FU_CONFIG || 'D:\\Program Files\\FileUpdate\\data\\config.json';
const root = process.env.FU_SOAK_ROOT || 'I:\\Temp\\FileUpdate-Regression';
const source = path.join(root, 'SoakSource');
const outputRoot = path.join(root, 'SoakOutput');
const logPath = process.env.FU_SOAK_LOG || 'C:\\Windows\\Temp\\soak-web-1015.jsonl';

fs.mkdirSync(source, { recursive: true });
fs.mkdirSync(outputRoot, { recursive: true });
if (!fs.existsSync(path.join(source, 'soak-a.txt'))) {
  fs.writeFileSync(path.join(source, 'soak-a.txt'), 'soak file a', 'utf8');
  fs.writeFileSync(path.join(source, 'soak-b.txt'), 'soak file b', 'utf8');
}
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const token = config.webToken;
const deadline = Date.now() + hours * 3600 * 1000;
let sequence = 0;
let passed = 0;
let failed = 0;

function log(record) {
  fs.appendFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n', 'utf8');
}

async function api(pathname, options = {}) {
  const response = await fetch(`${base}${pathname}${pathname.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', 'X-FileUpdate-Token': token, ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

async function one() {
  sequence += 1;
  const started = Date.now();
  const output = path.join(outputRoot, `run-${sequence}-${Date.now()}`);
  try {
    const submitted = await api('/api/path-job', {
      method: 'POST',
      body: JSON.stringify({ source, output, includeArchives: false }),
    });
    let job = null;
    for (let index = 0; index < 240; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const state = await api('/api/state');
      job = (state.state.history || []).find((item) => item.id === submitted.job.id);
      if (job) break;
    }
    if (!job || job.state !== 'completed' || job.failed !== 0) {
      throw new Error(`job=${job ? job.state : 'timeout'} failed=${job ? job.failed : '?'}`);
    }
    passed += 1;
    log({ event: 'pass', sequence, elapsedMs: Date.now() - started, completed: job.completedFiles });
    fs.rmSync(output, { recursive: true, force: true });
  } catch (error) {
    failed += 1;
    log({ event: 'fail', sequence, elapsedMs: Date.now() - started, error: String(error.message || error) });
  }
}

(async () => {
  log({ event: 'start', hours, deadline: new Date(deadline).toISOString(), base });
  while (Date.now() < deadline) {
    await one();
    await new Promise((resolve) => setTimeout(resolve, 3000));
    if (sequence % 60 === 0) {
      log({ event: 'checkpoint', sequence, passed, failed, remainingMinutes: Math.round((deadline - Date.now()) / 60000) });
    }
  }
  log({ event: 'finish', sequence, passed, failed });
  console.log(JSON.stringify({ hours, sequence, passed, failed }));
})().catch((error) => {
  log({ event: 'crash', error: String(error.message || error) });
  console.error(error);
  process.exitCode = 1;
});
