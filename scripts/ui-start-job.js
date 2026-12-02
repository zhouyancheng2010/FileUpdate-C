'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const source = path.join(root, 'test', 'runtime', 'source');
const output = path.join(root, 'test', 'runtime', 'ui-out');
fs.rmSync(output, { recursive: true, force: true });

http.get('http://127.0.0.1:9222/json', (res) => {
  let body = '';
  res.on('data', (chunk) => { body += chunk; });
  res.on('end', async () => {
    const target = JSON.parse(body)[0];
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    let id = 0;
    const pending = new Map();
    const send = (method, params = {}) => new Promise((resolve) => {
      const next = ++id;
      pending.set(next, resolve);
      ws.send(JSON.stringify({ id: next, method, params }));
    });
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    };
    ws.onopen = async () => {
      await send('Network.enable');
      await send('Network.clearBrowserCache');
      await send('Page.enable');
      await send('Page.reload', { ignoreCache: true });
      await new Promise((resolve) => setTimeout(resolve, 3500));
      const expression = `
        (() => {
          document.querySelector('.nav-item[data-nav="directory"]').click();
          const source = document.querySelector('#dirSource');
          source.value = ${JSON.stringify(source)};
          source.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#dirOutput').value = ${JSON.stringify(output)};
          document.querySelector('#dirResetResume').checked = true;
          document.querySelector('#btnStartDirectory').click();
          return true;
        })()
      `;
      await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(root, 'test', 'ui-active-job.png'), Buffer.from(shot.result.data, 'base64'));
      const state = await send('Runtime.evaluate', {
        expression: `JSON.stringify({card:document.querySelector('#directoryJobCard')?.innerText?.slice(0,400), logs:document.querySelector('#logCount')?.innerText, view:document.querySelector('.view.active')?.dataset.view})`,
        returnByValue: true,
      });
      console.log(state.result.value);
      ws.close();
    };
  });
});
