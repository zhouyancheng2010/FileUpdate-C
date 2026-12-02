'use strict';

const fs = require('fs');
const path = require('path');

const baseUrl = process.env.FU_WEB_URL || 'http://127.0.0.1:980';
const token = process.env.FU_WEB_TOKEN || 'testtoken123456';
const root = path.resolve(__dirname, '..');
const runtime = path.join(root, 'test', 'runtime');
const query = `token=${encodeURIComponent(token)}`;

async function api(pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}${pathname.includes('?') ? '&' : '?'}${query}`, {
    ...options,
    headers: {
      ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      'X-FileUpdate-Token': token,
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

async function waitJob(jobId) {
  for (let index = 0; index < 240; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const state = await api('/api/state');
    if (state.state.activeJob && state.state.activeJob.id === jobId) continue;
    const item = (state.state.history || []).find((entry) => entry.id === jobId);
    if (item) return item;
  }
  throw new Error(`任务超时：${jobId}`);
}

(async () => {
  const health = await api('/api/health');
  if (!health.ok) throw new Error('Web 服务不可用');
  console.log('Web 服务在线');

  const output = path.join(runtime, 'web-test-out');
  fs.rmSync(output, { recursive: true, force: true });
  const submitted = await api('/api/path-job', {
    method: 'POST',
    body: JSON.stringify({
      source: path.join(runtime, 'source'),
      output,
      includeArchives: true,
    }),
  });
  const pathJob = await waitJob(submitted.job.id);
  console.log('路径任务：', pathJob.state, pathJob.completedFiles, pathJob.failed);
  if (pathJob.state !== 'completed' || pathJob.failed !== 0) throw new Error('路径任务失败');
  if (!fs.existsSync(path.join(output, 'hello.txt'))) throw new Error('路径任务缺少输出文件');

  const form = new FormData();
  form.append('files', new Blob([Buffer.from('web upload test 中文')]), 'folder/a.txt');
  form.append('files', new Blob([Buffer.from('{"ok":true}')]), 'folder/nested/b.json');
  const uploaded = await api('/api/upload', { method: 'POST', body: form });
  let status = null;
  for (let index = 0; index < 240; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    status = await api(`/api/upload/${uploaded.uploadId}/status`);
    if (status.job && ['completed', 'error', 'cancelled'].includes(status.job.state)) break;
  }
  if (!status || status.job.state !== 'completed' || !status.downloadUrl) {
    throw new Error(`上传任务失败：${JSON.stringify(status)}`);
  }
  const download = await fetch(`${baseUrl}${status.downloadUrl}?${query}`);
  if (!download.ok) throw new Error(`下载失败：HTTP ${download.status}`);
  const zipPath = path.join(runtime, 'web-test-result.zip');
  fs.writeFileSync(zipPath, Buffer.from(await download.arrayBuffer()));
  console.log('上传任务：completed，下载包：', zipPath, fs.statSync(zipPath).size, 'bytes');
  console.log('WEB TESTS PASSED');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
