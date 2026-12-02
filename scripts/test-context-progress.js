'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const root = path.resolve(__dirname, '..');
const electron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const source = path.join(root, 'test', 'runtime', 'ctx-source');
const output = path.join(root, 'test', 'runtime', 'ctx-output');

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    }).on('error', reject);
  });
}

function connect(target) {
  return new Promise((resolve) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    let id = 0;
    const pending = new Map();
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    };
    ws.onopen = () => {
      resolve({
        send: (method, params = {}) => new Promise((done) => {
          const next = ++id;
          pending.set(next, done);
          ws.send(JSON.stringify({ id: next, method, params }));
        }),
        close: () => ws.close(),
      });
    };
  });
}

(async () => {
  const mainTarget = (await getJson('http://127.0.0.1:9222/json')).find((item) => item.type === 'page');
  const main = await connect(mainTarget);
  await main.send('Runtime.enable');
  const expression = `window.fileupdate.engine.rpc('update_config', { config: { outputDir: ${JSON.stringify(output)} } }).then(() => 'ok').catch(e => 'ERR:' + e.message)`;
  const result = await main.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  console.log('config:', result.result.value);
  main.close();

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const second = spawn(electron, [root, '--inplace', source], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: 'ignore',
  });
  second.unref();

  let progressTarget = null;
  for (let index = 0; index < 20; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const targets = await getJson('http://127.0.0.1:9222/json');
    progressTarget = targets.find((item) => item.title.includes('FileUpdate 进度'));
    if (progressTarget) break;
  }
  if (!progressTarget) throw new Error('progress window not found');
  await new Promise((resolve) => setTimeout(resolve, 900));
  const progress = await connect(progressTarget);
  await progress.send('Page.enable');
  const shot = await progress.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(root, 'test', 'progress-overlay.png'), Buffer.from(shot.result.data, 'base64'));
  const state = await progress.send('Runtime.evaluate', {
    expression: `JSON.stringify({state:document.querySelector('#stateText').innerText, percent:document.querySelector('#percentText').innerText, files:document.querySelector('#fileText').innerText})`,
    returnByValue: true,
  });
  console.log(state.result.value);
  progress.close();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
