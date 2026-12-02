'use strict';

// 服务模式压测：通过 Web API 提交真实大目录任务。
// 用法：
//   $env:FU_WEB_TOKEN='...'
//   $env:FU_STRESS_SOURCE='F:\杨科恩'
//   $env:FU_STRESS_OUTPUT='I:\FileUpdate-stress-service'
//   node scripts/stress-web.js

const baseUrl = process.env.FU_WEB_URL || 'http://127.0.0.1:980';
const token = process.env.FU_WEB_TOKEN || '';
const source = process.env.FU_STRESS_SOURCE || 'F:\\杨科恩';
const output = process.env.FU_STRESS_OUTPUT || 'I:\\FileUpdate-stress-service';
const query = token ? `token=${encodeURIComponent(token)}` : '';

async function api(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}${path.includes('?') ? '&' : '?'}${query}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { 'X-FileUpdate-Token': token } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await response.json();
  if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

(async () => {
  const health = await api('/api/health');
  if (!health.ok) throw new Error('Web 服务不可用');
  console.log('service web online');
  const start = await api('/api/path-job', {
    method: 'POST',
    body: JSON.stringify({
      source,
      output,
      includeArchives: true,
      // 默认续跑：已完成的输出文件通过断点指纹跳过。
      resetResume: process.env.FU_STRESS_RESET === '1',
    }),
  });
  const id = start.job.id;
  console.log(`stress job=${id}`);
  const startedAt = Date.now();
  let last = 0;
  for (;;) {
    const state = await api('/api/state');
    const active = state.state.activeJob;
    if (active && active.id === id) {
      if (Date.now() - last > 15000) {
        last = Date.now();
        console.log(JSON.stringify({
          elapsed: `${Math.round((Date.now() - startedAt) / 1000)}s`,
          files: `${active.completedFiles}/${active.discovered}`,
          failed: active.failed,
          speed: active.speedText,
          stage: active.stage,
          percent: active.percent,
        }));
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
      continue;
    }
    const item = (state.state.history || []).find((entry) => entry.id === id);
    if (item) {
      console.log(JSON.stringify({
        state: item.state,
        files: `${item.completedFiles}/${item.discovered}`,
        failed: item.failed,
        bytes: item.bytesDone,
        elapsedMs: item.elapsedMs,
        speed: item.speedText,
        message: item.message,
      }));
      return;
    }
    if (Date.now() - startedAt > 24 * 60 * 60 * 1000) throw new Error('stress timeout');
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
