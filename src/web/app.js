'use strict';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const TOKEN_STORAGE_KEY = 'fu.web.token';

// 令牌只从 URL fragment 读取（fragment 不会发送给服务器），
// 兼容旧链接时不会从 query 读取令牌；读取后立即从地址栏清除。
function consumeTokenFromUrl() {
  const hashToken = new URLSearchParams(location.hash.replace(/^#/, '')).get('token') || '';
  const search = new URLSearchParams(location.search);
  const hadQueryToken = search.has('token');
  if (hashToken || hadQueryToken) {
    search.delete('token');
    const query = search.toString();
    const clean = `${location.pathname}${query ? `?${query}` : ''}`;
    try { history.replaceState(null, '', clean); } catch { /* ignore */ }
  }
  return hashToken;
}

let token = consumeTokenFromUrl() || localStorage.getItem(TOKEN_STORAGE_KEY) || '';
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

// 0.0.0.0 是显式的局域网暴露：在页面顶部持续展示警告，不做静默处理。
function applyWebInfo(info) {
  if (!info) return;
  const banner = $('#lanWarning');
  if (!banner) return;
  const exposed = info.lanExposed === true || info.bind === '0.0.0.0';
  if (!exposed) {
    banner.hidden = true;
    banner.style.display = 'none';
    return;
  }
  const text = $('#lanWarningText');
  if (text) {
    text.textContent = info.warning ||
      'Web 控制台正在 0.0.0.0 上以 HTTP 明文监听，局域网内其他主机可访问。请仅在可信网络使用并保护访问令牌。';
  }
  banner.hidden = false;
  banner.style.display = 'flex';
}

// API 请求统一用 x-fileupdate-token 头，不把令牌拼进 URL。
function withToken(url) {
  return url;
}

// 【兼容例外】EventSource / 浏览器直接下载无法设置请求头，旧版服务与脚本
// 仍可能使用 ?token=；页面优先申请短时票据，仅在票据申请失败时回退到这里。
// 服务端只在这两个端点接受查询参数，普通 API 会拒绝（见 web-server.js）。
function withQueryToken(url) {
  if (!token) return url;
  return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
}

// 用已鉴权的请求头换取短时、限定用途的 HMAC 票据。
async function requestTicket(scope, extra = {}) {
  const data = await api('/api/ticket', {
    method: 'POST',
    body: JSON.stringify({ scope, ...extra }),
  });
  return String(data.ticket || '');
}

// 下载链接无法设置请求头：优先生成带短时票据的 URL，失败时回退旧查询令牌。
async function downloadUrlWithTicket(baseUrl, uploadId) {
  if (!token) return baseUrl;
  try {
    const ticket = await requestTicket('download', { uploadId });
    if (ticket) {
      return `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}ticket=${encodeURIComponent(ticket)}`;
    }
  } catch {
    // 回退到旧版查询令牌，保证下载仍可用。
  }
  return withQueryToken(baseUrl);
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
    applyWebInfo(health.info);
    if ($('#webVersion')) $('#webVersion').textContent = `v${health.version || '1.0.0'}`;
    setStatus(true, '在线');
    $('#engineState').textContent = 'ONLINE';
    const state = await api('/api/state');
    applyWebInfo(state.web);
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

let eventsGeneration = 0;

async function eventStreamUrl() {
  if (!token) return '/api/events';
  try {
    const ticket = await requestTicket('events');
    if (ticket) return `/api/events?ticket=${encodeURIComponent(ticket)}`;
  } catch (error) {
    // 令牌无效时不再自动重连，等用户在令牌浮层重新输入后由 loadInitial 重连。
    if (String(error.message).includes('令牌')) return null;
    // 其他错误回退到旧版查询令牌，保证旧服务/旧脚本仍可连接。
  }
  return withQueryToken('/api/events');
}

async function connectEvents() {
  const generation = ++eventsGeneration;
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  const url = await eventStreamUrl();
  // 页面可能在等待票据期间重新发起连接，旧连接直接丢弃。
  if (!url || generation !== eventsGeneration) return;
  const source = new EventSource(url);
  eventSource = source;
  source.onmessage = (event) => {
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
  source.onerror = () => {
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
    applyWebInfo(data.web);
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
  const uploadId = currentUpload.uploadId;
  try {
    const data = await api(`/api/upload/${uploadId}/status`);
    if (data.job) setJob(data.job);
    if (data.job && data.job.state === 'completed') {
      $('#uploadDetail').textContent = '处理完成，可以下载明文 ZIP';
      $('#downloadBox').hidden = false;
      $('#downloadSummary').textContent = `${data.fileCount} 个文件 · ${formatBytes(data.bytes)}`;
      const link = $('#downloadLink');
      link.dataset.uploadId = uploadId;
      link.href = await downloadUrlWithTicket(data.downloadUrl, uploadId);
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
    localStorage.setItem(TOKEN_STORAGE_KEY, token);
    $('#tokenOverlay').classList.remove('show');
    loadInitial();
  });
  // 下载链接无法携带请求头：点击时重新申请短时票据，避免票据过期后 401。
  $('#downloadLink').addEventListener('click', async (event) => {
    const link = event.currentTarget;
    const uploadId = link.dataset.uploadId;
    if (!token || !uploadId) return;
    event.preventDefault();
    link.href = await downloadUrlWithTicket(`/api/upload/${uploadId}/download`, uploadId);
    window.location.href = link.href;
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
  if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
  loadInitial();
});

