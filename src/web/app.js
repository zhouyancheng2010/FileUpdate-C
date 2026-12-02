'use strict';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

let token = new URLSearchParams(location.search).get('token') || localStorage.getItem('fu.web.token') || '';
let selectedFiles = [];
let currentUpload = null;
let pollTimer = null;
let eventSource = null;
let logs = [];
let lastJob = null;

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function formatBytes(value) {
  let size = Number(value) || 0;
  if (size <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size >= 100 || unit === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
}

function formatDuration(ms) {
  const value = Number(ms) || 0;
  if (value <= 0) return '--';
  const seconds = Math.floor(value / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

function toast(message, type = 'info') {
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  node.textContent = message;
  $('#toasts').appendChild(node);
  setTimeout(() => node.remove(), 4200);
}

function withToken(url) {
  if (!token) return url;
  return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
}

async function api(path, options = {}) {
  const response = await fetch(withToken(path), {
    ...options,
    headers: {
      ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { 'x-fileupdate-token': token } : {}),
      ...(options.headers || {}),
    },
  });
  if (response.status === 401) {
    showToken();
    throw new Error('访问令牌无效或缺失');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) throw new Error(data.error || `请求失败（${response.status}）`);
  return data;
}

function showToken() {
  $('#tokenInput').value = token;
  $('#tokenOverlay').classList.add('show');
}

function setStatus(ok, text) {
  const chip = $('#serverStatus');
  chip.classList.toggle('off', !ok);
  $('span', chip).textContent = text;
}

function setJob(job) {
  lastJob = job || lastJob;
  const active = job || null;
  const isWatch = Boolean(active && (active.watch || active.mode === 'watch'));
  const state = active ? active.state : 'idle';
  const stateLabel = isWatch ? '监听中' : ({ running: '运行中', cancelling: '取消中', completed: '已完成', completed_with_warnings: '完成（有警告）', error: '失败', cancelled: '已取消', stopped: '已停止', idle: '空闲' }[state] || state);
  $('#jobState').textContent = stateLabel;
  $('#jobState').className = `pill ${(isWatch || state === 'running') ? 'running' : (state === 'completed' || state === 'completed_with_warnings') ? 'done' : state === 'error' ? 'error' : ''}`;
  $('#jobName').textContent = isWatch ? '文件监控' : active ? (active.mode === 'files' ? '上传文件下载' : active.mode === 'inplace' ? '原地下载' : '目录下载任务') : '等待任务';
  $('#jobPath').textContent = active ? (active.current || active.source || '准备中…') : '还没有运行中的任务';
  const percent = active ? Math.max(0, Math.min(100, Number(active.percent) || 0)) : 0;
  $('#jobBar').style.width = `${percent}%`;
  $('#jobPercent').textContent = `${percent.toFixed(0)}%`;
  $('#jobFiles').textContent = active ? `${active.completedFiles || 0} / ${active.discovered || 0}` : '0 / 0';
  $('#jobBytes').textContent = active ? `${formatBytes(active.bytesDone)} / ${formatBytes(active.bytesTotal)}` : '0 B';
  $('#jobSpeed').textContent = active ? `${formatBytes(active.speed)}/s` : '0 B/s';
  $('#jobFailed').textContent = active ? (active.failed || 0) : 0;
  $('#jobEta').textContent = isWatch ? '持续监听' : active && active.state === 'running' ? (active.etaText || '--') : '--';
  $('#jobStage').textContent = isWatch ? '等待文件变化' : active ? (active.stage || '处理中') : '空闲';
  $('#jobElapsed').textContent = active ? `已用 ${formatDuration(active.elapsedMs)}` : '--';
}

function appendLog(entry) {
  logs.push(entry);
  if (logs.length > 600) logs.splice(0, logs.length - 500);
  renderLogs();
}

function renderLogs() {
  const list = $('#logList');
  if (!logs.length) {
    list.innerHTML = '<div class="empty">等待引擎日志…</div>';
    $('#logCount').textContent = '0 条';
    return;
  }
  list.innerHTML = logs.slice(-400).map((entry) => {
    const time = (entry.timeText || '').slice(11) || '--:--:--';
    return `<div class="log-row"><span class="log-time">${escapeHtml(time)}</span><span class="log-level ${escapeHtml(entry.level)}">${escapeHtml((entry.level || 'info').toUpperCase())}</span><span class="log-message">${entry.jobId ? `<span style="color:#8250df">[${escapeHtml(String(entry.jobId).slice(0, 8))}]</span> ` : ''}${escapeHtml(entry.message)}</span></div>`;
  }).join('');
  $('#logCount').textContent = `${logs.length} 条`;
  list.scrollTop = list.scrollHeight;
}

async function loadInitial() {
  try {
    const health = await api('/api/health');
    if ($('#webVersion')) $('#webVersion').textContent = `v${health.version || '1.0.0'}`;
    setStatus(true, '在线');
    $('#engineState').textContent = 'ONLINE';
    const state = await api('/api/state');
    setStatus(true, '在线');
    if (state.state && state.state.config) {
      $('#workerCount').textContent = state.state.config.fileWorkers || 8;
      if (!$('#sourceInput').value) $('#sourceInput').value = state.state.config.sourceDir || '';
      if (!$('#outputInput').value) $('#outputInput').value = state.state.config.outputDir || '';
    }
    const logsData = await api('/api/logs?limit=300');
    logs = logsData.logs || [];
    renderLogs();
    setJob(state.state ? state.state.activeJob : null);
    connectEvents();
    startPolling();
    $('#tokenOverlay').classList.remove('show');
  } catch (error) {
    setStatus(false, '离线');
    $('#engineState').textContent = 'OFFLINE';
    if (!String(error.message).includes('令牌')) toast(error.message, 'error');
  }
}

function connectEvents() {
  if (eventSource) eventSource.close();
  eventSource = new EventSource(withToken('/api/events'));
  eventSource.onmessage = (event) => {
    try {
      const message = JSON.parse(event.data);
      if (message.name === 'log' && message.data) appendLog(message.data);
      if (message.name === 'job' && message.data) {
        setJob(message.data);
        if (['completed', 'completed_with_warnings', 'error', 'cancelled'].includes(message.data.state)) {
          setTimeout(refreshState, 350);
        }
      }
      if (message.name === 'ready' || message.name === 'state') {
        if (message.data && message.data.config) {
          if (!$('#sourceInput').value) $('#sourceInput').value = message.data.config.sourceDir || '';
          if (!$('#outputInput').value) $('#outputInput').value = message.data.config.outputDir || '';
        }
      }
    } catch {
      // ignore
    }
  };
  eventSource.onerror = () => {
    setStatus(false, '重连中');
    clearTimeout(window.__sseRetry);
    window.__sseRetry = setTimeout(connectEvents, 3000);
  };
}

function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(refreshState, 2500);
}

async function refreshState() {
  try {
    const data = await api('/api/state');
    setStatus(true, '在线');
    setJob(data.state ? data.state.activeJob : null);
    if (data.state && data.state.config) {
      $('#workerCount').textContent = data.state.config.fileWorkers || 8;
    }
    if (currentUpload) await refreshUpload();
  } catch {
    // SSE reconnect handles status
  }
}

async function startPathJob() {
  const source = $('#sourceInput').value.trim();
  const output = $('#outputInput').value.trim();
  if (!source || !output) return toast('请填写源目录与输出目录', 'error');
  try {
    localStorage.setItem('fu.web.source', source);
    localStorage.setItem('fu.web.output', output);
    const result = await api('/api/path-job', {
      method: 'POST',
      body: JSON.stringify({
        source,
        output,
        includeArchives: $('#pathArchives').checked,
        resetResume: $('#pathReset').checked,
      }),
    });
    setJob(result.job);
    toast('任务已提交，处理进度会自动刷新。');
  } catch (error) {
    toast(error.message, 'error');
  }
}

function handleFiles(files) {
  selectedFiles = Array.from(files || []);
  const summary = $('#fileSummary');
  if (!selectedFiles.length) {
    summary.textContent = '未选择文件';
    $('#btnUpload').disabled = true;
    return;
  }
  const total = selectedFiles.reduce((sum, file) => sum + file.size, 0);
  summary.textContent = `${selectedFiles.length} 个文件 · ${formatBytes(total)}`;
  $('#btnUpload').disabled = false;
}

function startUpload() {
  if (!selectedFiles.length) return;
  const form = new FormData();
  for (const file of selectedFiles) {
    form.append('files', file, file.webkitRelativePath || file.name);
  }
  $('#btnUpload').disabled = true;
  $('#uploadProgress').hidden = false;
  $('#downloadBox').hidden = true;
  $('#uploadBar').style.width = '0%';
  $('#uploadPercent').textContent = '0%';
  $('#uploadDetail').textContent = '正在上传到主机…';
  const xhr = new XMLHttpRequest();
  xhr.open('POST', withToken('/api/upload'));
  if (token) xhr.setRequestHeader('x-fileupdate-token', token);
  xhr.upload.onprogress = (event) => {
    if (!event.lengthComputable) return;
    const percent = Math.round((event.loaded / event.total) * 100);
    $('#uploadBar').style.width = `${percent}%`;
    $('#uploadPercent').textContent = `${percent}%`;
    $('#uploadDetail').textContent = `${formatBytes(event.loaded)} / ${formatBytes(event.total)}`;
  };
  xhr.onerror = () => {
    toast('上传失败，请检查网络或令牌。', 'error');
    $('#btnUpload').disabled = false;
  };
  xhr.onload = () => {
    let data = {};
    try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
    if (xhr.status === 401) {
      showToken();
      $('#btnUpload').disabled = false;
      return;
    }
    if (xhr.status < 200 || xhr.status >= 300 || data.ok === false) {
      toast(data.error || `上传失败（${xhr.status}）`, 'error');
      $('#btnUpload').disabled = false;
      return;
    }
    currentUpload = data;
    $('#uploadDetail').textContent = '上传完成，C++ 引擎正在处理…';
    $('#uploadPercent').textContent = '100%';
    refreshUpload();
  };
  xhr.send(form);
}

async function refreshUpload() {
  if (!currentUpload || !currentUpload.uploadId) return;
  try {
    const data = await api(`/api/upload/${currentUpload.uploadId}/status`);
    if (data.job) setJob(data.job);
    if (data.job && data.job.state === 'completed') {
      $('#uploadDetail').textContent = '处理完成，可以下载明文 ZIP';
      $('#downloadBox').hidden = false;
      $('#downloadSummary').textContent = `${data.fileCount} 个文件 · ${formatBytes(data.bytes)}`;
      $('#downloadLink').href = withToken(data.downloadUrl);
      $('#btnUpload').disabled = false;
      currentUpload = null;
    } else if (data.job && ['error', 'cancelled'].includes(data.job.state)) {
      $('#uploadDetail').textContent = data.job.message || '处理失败';
      $('#btnUpload').disabled = false;
      currentUpload = null;
    }
  } catch {
    // next poll retries
  }
}

function bind() {
  $$('.tab').forEach((tab) => tab.addEventListener('click', () => {
    $$('.tab').forEach((item) => item.classList.toggle('active', item === tab));
    $$('.tab-panel').forEach((panel) => panel.classList.toggle('active', panel.dataset.panel === tab.dataset.tab));
  }));
  $('#btnPathJob').addEventListener('click', startPathJob);
  $('#btnChooseFiles').addEventListener('click', () => $('#fileInput').click());
  $('#btnChooseFolder').addEventListener('click', () => $('#folderInput').click());
  $('#fileInput').addEventListener('change', (event) => handleFiles(event.target.files));
  $('#folderInput').addEventListener('change', (event) => handleFiles(event.target.files));
  $('#btnUpload').addEventListener('click', startUpload);
  $('#btnToken').addEventListener('click', showToken);
  $('#btnSaveToken').addEventListener('click', () => {
    token = $('#tokenInput').value.trim();
    localStorage.setItem('fu.web.token', token);
    $('#tokenOverlay').classList.remove('show');
    loadInitial();
  });
  const drop = $('#dropzone');
  ['dragenter', 'dragover'].forEach((name) => drop.addEventListener(name, (event) => {
    event.preventDefault();
    drop.classList.add('drag');
  }));
  ['dragleave', 'drop'].forEach((name) => drop.addEventListener(name, (event) => {
    event.preventDefault();
    drop.classList.remove('drag');
  }));
  drop.addEventListener('drop', (event) => handleFiles(event.dataTransfer.files));
  $('#sourceInput').value = localStorage.getItem('fu.web.source') || '';
  $('#outputInput').value = localStorage.getItem('fu.web.output') || '';
  $('#footerUrl').textContent = location.origin;
}

document.addEventListener('DOMContentLoaded', () => {
  bind();
  if (token) localStorage.setItem('fu.web.token', token);
  loadInitial();
});
