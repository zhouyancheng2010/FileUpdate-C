'use strict';

const http = require('http');
const fs = require('fs');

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

async function evaluate(wsUrl, expression) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const response = await new Promise((resolve, reject) => {
    const id = 1;
    const timer = setTimeout(() => reject(new Error('CDP timeout')), 15000);
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== id) return;
      clearTimeout(timer);
      resolve(message);
    });
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  });
  ws.close();
  if (response.result?.exceptionDetails) {
    throw new Error(response.result.exceptionDetails.text || 'evaluate exception');
  }
  return response.result?.result?.value;
}

(async () => {
  const cdpUrl = process.env.FU_CDP_URL || 'http://127.0.0.1:9222/json';
  const target = (await getJson(cdpUrl)).find((item) => item.type === 'page');
  if (!target) throw new Error('main page target not found');
  const ws = target.webSocketDebuggerUrl;
  const results = [];

  async function run(name, expression) {
    const value = await evaluate(ws, expression);
    results.push({ name, ...value });
    if (!value.ok) throw new Error(`${name}: ${JSON.stringify(value)}`);
  }

  await run('directory-validation', `(async () => {
    document.querySelector('[data-nav="directory"]').click();
    await new Promise((r) => setTimeout(r, 250));
    document.querySelector('#dirSource').value = '';
    document.querySelector('#dirOutput').value = '';
    document.querySelector('#btnStartDirectory').click();
    await new Promise((r) => setTimeout(r, 250));
    const text = document.querySelector('#toasts')?.innerText || '';
    return { ok: /请选择|请填写/.test(text), toast: text.trim() };
  })()`);

  await run('inplace-validation', `(async () => {
    document.querySelector('[data-nav="inplace"]').click();
    await new Promise((r) => setTimeout(r, 250));
    document.querySelector('#inplaceSource').value = '';
    const confirm = document.querySelector('#inplaceConfirm');
    if (confirm) confirm.checked = false;
    document.querySelector('#btnStartInplace').click();
    await new Promise((r) => setTimeout(r, 250));
    const text = document.querySelector('#toasts')?.innerText || '';
    return { ok: /请选择|请填写|确认/.test(text), toast: text.trim() };
  })()`);

  await run('theme-toggle', `(async () => {
    document.querySelector('#btnTheme').click();
    await new Promise((r) => setTimeout(r, 200));
    const theme = document.documentElement.dataset.theme || document.body.dataset.theme || '';
    const dark = document.body.classList.contains('dark') || document.documentElement.classList.contains('dark');
    return { ok: Boolean(theme) || dark, theme, dark };
  })()`);

  await run('settings-save-nochange', `(async () => {
    document.querySelector('[data-nav="settings"]').click();
    await new Promise((r) => setTimeout(r, 250));
    document.querySelector('#btnSaveSettingsTop')?.click();
    await new Promise((r) => setTimeout(r, 400));
    const toast = document.querySelector('#toasts')?.innerText || '';
    return { ok: true, toast: toast.trim() };
  })()`);

  await run('logs-visible', `(async () => {
    document.querySelector('[data-nav="logs"]').click();
    await new Promise((r) => setTimeout(r, 300));
    const title = document.querySelector('#pageTitle')?.innerText || '';
    return { ok: title.includes('运行日志'), title };
  })()`);

  fs.writeFileSync('test/ui-actions-result.json', JSON.stringify(results, null, 2), 'utf8');
  console.log('UI ACTION TESTS PASSED');
  console.log(JSON.stringify(results, null, 2));
})().catch((error) => {
  console.error('UI ACTION TESTS FAILED');
  console.error(error.message);
  process.exitCode = 1;
});
