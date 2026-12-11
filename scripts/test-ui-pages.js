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

async function evaluate(webSocketUrl, expression) {
  const ws = new WebSocket(webSocketUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const result = await new Promise((resolve, reject) => {
    const id = 1;
    const timer = setTimeout(() => reject(new Error('CDP timeout')), 15000);
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== id) return;
      clearTimeout(timer);
      resolve(message);
    });
    ws.send(JSON.stringify({
      id,
      method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true },
    }));
  });
  ws.close();
  return result;
}

const PAGES = [
  ['overview', '概览'],
  ['watch', '文件监控'],
  ['directory', '目录下载'],
  ['inplace', '原地下载'],
  ['web', 'Web 访问'],
  ['logs', '运行日志'],
  ['settings', '设置'],
];

(async () => {
  const cdpUrl = process.env.FU_CDP_URL || 'http://127.0.0.1:9222/json';
  const target = (await getJson(cdpUrl)).find((item) => item.type === 'page');
  if (!target) throw new Error('main page target not found');

  const failures = [];
  const results = [];
  for (const [nav, expected] of PAGES) {
    const expression = `(async () => {
      const button = document.querySelector('[data-nav="${nav}"]');
      if (!button) return { ok: false, error: 'nav missing' };
      button.click();
      await new Promise((resolve) => setTimeout(resolve, 350));
      const title = (document.querySelector('#pageTitle')?.innerText || '').trim();
      const active = document.querySelector('.nav-item.active')?.dataset.nav || '';
      return { ok: title.includes(${JSON.stringify(expected)}) && active === ${JSON.stringify(nav)}, title, active };
    })()`;
    const response = await evaluate(target.webSocketDebuggerUrl, expression);
    const value = response?.result?.result?.value || { ok: false, error: 'no value' };
    results.push({ nav, expected, ...value });
    if (!value.ok) failures.push(`${nav}: title=${value.title}, active=${value.active}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  const settingsExpression = `(async () => {
    document.querySelector('[data-nav="settings"]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const items = Array.from(document.querySelectorAll('[data-settings-target]'));
    const seen = [];
    for (const item of items) {
      item.click();
      await new Promise((resolve) => setTimeout(resolve, 120));
      const id = item.dataset.settingsTarget;
      const panel = document.getElementById(id);
      seen.push({ id, visible: Boolean(panel) && getComputedStyle(panel).display !== 'none' });
    }
    return seen;
  })()`;
  const settingsResponse = await evaluate(target.webSocketDebuggerUrl, settingsExpression);
  const subpages = settingsResponse?.result?.result?.value || [];
  for (const item of subpages) {
    if (!item.visible) failures.push(`settings:${item.id} not visible`);
  }

  fs.writeFileSync('test/ui-pages-result.json', JSON.stringify({ results, subpages, failures }, null, 2), 'utf8');
  if (failures.length) {
    console.error('UI PAGE TESTS FAILED');
    for (const failure of failures) console.error(' - ' + failure);
    process.exitCode = 1;
  } else {
    console.log('UI PAGE TESTS PASSED');
    console.log('pages=' + results.length + ' settings=' + subpages.length);
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
