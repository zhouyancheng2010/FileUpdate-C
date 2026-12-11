'use strict';

const api = window.fileupdate;
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const PAGE_META = {
  overview: { title: '概览', eyebrow: 'WORKSPACE / OVERVIEW', subtitle: '监控、批量目录与原地下载，一个原生引擎完成。' },
  watch: { title: '文件监控', eyebrow: 'WORKSPACE / WATCH', subtitle: '新文件进入接收目录后，自动写入下载副本。' },
  directory: { title: '目录下载', eyebrow: 'WORKSPACE / DIRECTORY', subtitle: '面向 500GB 以上目录的流式批量处理。' },
  inplace: { title: '原地下载', eyebrow: 'WORKSPACE / IN-PLACE', subtitle: '安全副本，或就地把加密文件替换为明文。' },
  logs: { title: '运行日志', eyebrow: 'WORKSPACE / LOGS', subtitle: '来自 C++ 引擎的实时事件与处理明细。' },
  web: { title: 'Web 访问', eyebrow: 'WORKSPACE / WEB', subtitle: '在本机或局域网浏览器中提交任务、上传文件并下载明文。' },
  settings: { title: '设置', eyebrow: 'WORKSPACE / SETTINGS', subtitle: '性能、归档工具与 Windows 集成。' },
};

const MODE_LABEL = {
  directory: '目录',
  files: '文件',
  inplace: '原地',
  watch: '监控',
};

const state = {
  view: 'overview',
  info: null,
  engineReady: false,
  engineRunning: false,
  config: null,
  activeJob: null,
  watch: null,
  history: [],
  logs: [],
  logPaused: false,
  dirFiles: [],
  // 原地下载默认就是覆盖替换；用户手动切到安全副本后会记住选择。
  inplaceMode: localStorage.getItem('fu.inplaceMode') === 'copy' ? 'copy' : 'replace',
  settingsDirty: false,
  selectedTheme: localStorage.getItem('fu.theme') === 'dark' ? 'dark' : 'light',
  disk: null,
  tools: null,
  web: null,
  webDirty: false,
  service: null,
  engineMode: 'local',
  dirOptionsInit: false,
  maxTimer: null,
  update: null,
  updateDismissed: '',
};

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 100 || unit === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
}

function formatSpeed(bytes) {
  return `${formatBytes(bytes)}/s`;
}

function formatDuration(ms) {
  const value = Number(ms) || 0;
  if (value <= 0) return '--';
  const seconds = Math.floor(value / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return `${minutes} 分 ${rest} 秒`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时 ${minutes % 60} 分`;
}

function formatDate(ms) {
  if (!ms) return '—';
  const date = new Date(Number(ms));
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false });
}

function shortPath(value, max = 66) {
  const text = String(value || '');
  if (text.length <= max) return text;
  const keep = Math.floor((max - 3) / 2);
  return `${text.slice(0, keep)}...${text.slice(-keep)}`;
}

function basename(value) {
  const text = String(value || '').replace(/[\\/]+$/, '');
  const parts = text.split(/[\\/]/);
  return parts[parts.length - 1] || text;
}

function setText(selector, value) {
  const node = $(selector);
  if (node) node.textContent = value == null ? '' : String(value);
}

function toast(message, type = 'info', title = '') {
  const stack = $('#toasts');
  if (!stack) return;
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  const icon = type === 'error' ? 'i-warning' : type === 'warn' ? 'i-warning' : 'i-check';
  node.innerHTML = `<svg><use href="#${icon}"/></svg><div>${title ? `<b>${escapeHtml(title)}</b>` : ''}${escapeHtml(message)}</div>`;
  stack.appendChild(node);
  setTimeout(() => {
    node.classList.add('out');
    setTimeout(() => node.remove(), 300);
  }, 4200);
}

function setStatus(ok, text) {
  state.engineRunning = ok;
  state.engineReady = ok;
  const chip = $('#engineChip');
  if (!chip) return;
  chip.className = `engine-chip ${ok ? 'online' : 'offline'}`;
  const label = $('span', chip);
  if (label) label.textContent = text || (ok
    ? (state.engineMode === 'service' ? 'C++ 服务在线' : 'C++ 引擎在线')
    : '引擎已停止');
  const dot = $('#sidebarStatusDot');
  if (dot) dot.className = `status-dot ${ok ? 'ok' : 'err'}`;
  setText('#sidebarStatusText', ok ? 'C++ 引擎在线' : '引擎未连接');
}

function navigate(view) {
  if (!PAGE_META[view]) return;
  state.view = view;
  $$('.nav-item').forEach((item) => item.classList.toggle('active', item.dataset.nav === view));
  $$('.view').forEach((section) => section.classList.toggle('active', section.dataset.view === view));
  setText('#pageTitle', PAGE_META[view].title);
  setText('#pageEyebrow', PAGE_META[view].eyebrow);
  setText('#pageSubtitle', PAGE_META[view].subtitle);
  const topSave = $('#btnSaveSettingsTop');
  if (topSave) topSave.hidden = view !== 'settings';
  const scroll = $('#pageScroll');
  if (scroll) {
    scroll.scrollTop = 0;
    requestAnimationFrame(() => { scroll.scrollTop = 0; });
  }
  if (view === 'settings') {
    if (!state.settingsDirty) fillSettings();
    refreshServiceStatus();
    requestAnimationFrame(updateSettingsNavOnScroll);
  }
}

function applyTheme(theme, persist = true) {
  state.selectedTheme = theme === 'light' ? 'light' : 'dark';
  document.body.dataset.theme = state.selectedTheme;
  localStorage.setItem('fu.theme', state.selectedTheme);
  const icon = $('#btnTheme svg use');
  if (icon) icon.setAttribute('href', state.selectedTheme === 'dark' ? '#i-moon' : '#i-sun');
  $$('#themeSwitch .seg-btn').forEach((button) => {
    button.classList.toggle('active', button.dataset.themeValue === state.selectedTheme);
  });
  if (persist) {
    api.engine.rpc('update_config', { config: { theme: state.selectedTheme } }).catch(() => {});
  }
}

async function refreshState() {
  try {
    const data = await api.engine.rpc('get_state', {}, 20000);
    state.engineRunning = true;
    setStatus(true, 'C++ 引擎在线');
    applyState(data);
    return data;
  } catch (error) {
    setStatus(false, '引擎未连接');
    return null;
  }
}

function applyState(data, initial = false) {
  if (!data) return;
  state.engineReady = true;
  state.engineRunning = true;
  if (data.engine) state.info = { ...(state.info || {}), ...data.engine };
  if (data.config) state.config = data.config;
  state.activeJob = data.activeJob || null;
  state.watch = data.watch || null;
  state.history = Array.isArray(data.history) ? data.history : [];
  state.disk = data.disk || state.disk || null;
  state.tools = data.tools || state.tools || null;
  if (!state.webDirty) fillWebForm();
  if (state.config && !state.dirOptionsInit) {
    const include = $('#dirIncludeArchives');
    const keep = $('#dirKeepFolder');
    if (include) include.checked = state.config.includeArchives !== false;
    if (keep) keep.checked = Boolean(state.config.keepArchiveFolder);
    state.dirOptionsInit = true;
  }
  if (state.config) {
    state.selectedTheme = state.config.theme || state.selectedTheme;
    applyTheme(state.selectedTheme, false);
    api.app.setCloseBehavior(Boolean(state.config.closeToTray)).catch(() => {});
    fillWatchDefaults();
    if (!state.settingsDirty) fillSettings();
  }
  renderAll();
  if (initial) {
    setTimeout(hideBoot, 420);
  }
}

function fillWatchDefaults() {
  if (!state.config) return;
  const source = $('#watchSource');
  const output = $('#watchOutput');
  // 配置是默认值来源；输入框聚焦编辑时不覆盖用户正在输入的内容。
  if (source && document.activeElement !== source) {
    source.value = state.config.sourceDir || source.value || '';
  }
  if (output && document.activeElement !== output) {
    output.value = state.config.outputDir || output.value || '';
  }
  const scan = $('#watchScanOnStart');
  if (scan && state.watch == null) scan.checked = state.config.watchScanOnStart !== false;
  const auto = $('#watchAutoRestart');
  if (auto) auto.checked = Boolean(state.config.autoStartWatch);
  const dirSource = $('#dirSource');
  const dirOutput = $('#dirOutput');
  if (dirSource && !dirSource.value) dirSource.value = localStorage.getItem('fu.dirSource') || '';
  if (dirOutput && !dirOutput.value) dirOutput.value = localStorage.getItem('fu.dirOutput') || state.config.outputDir || '';
  const inplaceSource = $('#inplaceSource');
  const inplaceOutput = $('#inplaceOutput');
  if (inplaceSource && !inplaceSource.value) inplaceSource.value = localStorage.getItem('fu.inplaceSource') || '';
  if (inplaceOutput && !inplaceOutput.value) inplaceOutput.value = localStorage.getItem('fu.inplaceOutput') || state.config.outputDir || '';
}

function renderAll() {
  renderEngine();
  renderOverview();
  renderWatch();
  renderDirectory();
  renderInplace();
  renderWarnings();
  renderWeb();
  renderService();
  renderHistory();
  updateSettingsSummary();
  renderSettingsStatus();
  updateNavBadge();
}

function updateSettingsNavOnScroll() {
  if (state.view !== 'settings') return;
  const items = $$('.settings-nav-item');
  if (!items.length) return;
  let current = items[0].dataset.settingsTarget;
  for (const item of items) {
    const section = document.getElementById(item.dataset.settingsTarget);
    if (section && section.getBoundingClientRect().top <= 176) current = item.dataset.settingsTarget;
  }
  items.forEach((item) => item.classList.toggle('active', item.dataset.settingsTarget === current));
}

function updateSettingsSummary() {
  const config = state.config || {};
  setText('#settingsThreadSummary', `${config.fileWorkers || 8} 文件 / ${config.archiveWorkers || 2} 归档`);
  setText('#settingsWindowSummary', formatBytes(config.inflightBytes || 1073741824));
  setText('#settingsToolSummary', config.resolved7z ? '7-Zip 已就绪' : '7-Zip 缺失');
  setText('#settingsToolSummarySub', config.resolvedRar ? 'RAR 重打包可用' : 'RAR 将输出为 ZIP');
  setText('#menuThreads', `${config.fileWorkers || 8} / ${config.archiveWorkers || 2}`);
  setText('#menuWindow', formatBytes(config.inflightBytes || 1073741824));
  setText('#menuTools', config.resolved7z ? (config.resolvedRar ? '全部就绪' : '7-Zip 就绪') : '缺失');
  setText('#menuEngineState', state.engineRunning ? '在线' : '离线');
  setText('#menuEngineMode', state.engineMode === 'service' ? 'SCM 服务' : '本地进程');
  setText('#menuJobState', state.activeJob ? '运行中' : (state.watch && state.watch.running ? '监控中' : '空闲'));
  const badge7z = $('#tool7zBadge');
  if (badge7z) {
    badge7z.textContent = config.resolved7z ? 'READY' : 'MISSING';
    badge7z.className = `badge ${config.resolved7z ? 'badge-ok' : 'badge-bad'}`;
  }
  const badgeRar = $('#toolRarBadge');
  if (badgeRar) {
    badgeRar.textContent = config.resolvedRar ? 'READY' : 'OPTIONAL';
    badgeRar.className = `badge ${config.resolvedRar ? 'badge-ok' : 'badge-warn'}`;
  }
  const badge = $('#settingsDirtyBadge');
  if (badge) {
    badge.textContent = state.settingsDirty ? '未保存' : '已保存';
    badge.closest('.settings-summary-item')?.classList.toggle('dirty', state.settingsDirty);
  }
}

function markSettingsDirty() {
  state.settingsDirty = true;
  const badge = $('#settingsDirtyBadge');
  if (badge) {
    badge.textContent = '未保存';
    badge.closest('.settings-summary-item')?.classList.add('dirty');
  }
  setText('#settingsStatus', '有未保存的修改');
  setText('#settingsFooterStatus', '有未保存的修改；点击保存后写入本机配置。');
}

function markSettingsClean() {
  state.settingsDirty = false;
  const badge = $('#settingsDirtyBadge');
  if (badge) {
    badge.textContent = '已保存';
    badge.closest('.settings-summary-item')?.classList.remove('dirty');
  }
  setText('#settingsStatus', '修改后点击保存生效');
  setText('#settingsFooterStatus', '修改后点击保存生效；正在运行的任务不受影响。');
}

function renderEngine() {
  const info = state.info || {};
  const config = state.config || {};
  setText('#runtimeEngine', `v${info.version || '1.0.24'} · ${(info.cpuCount || 0)} 核 · ${state.engineMode === 'service' ? 'SCM 服务' : '本地进程'} ${info.pid || ''}`);
  const engineBadge = $('#runtimeEngineBadge');
  if (engineBadge) {
    engineBadge.textContent = state.engineRunning ? 'ONLINE' : 'OFFLINE';
    engineBadge.className = `badge ${state.engineRunning ? 'badge-ok' : 'badge-bad'}`;
  }
  const seven = config.resolved7z || (state.tools && state.tools.sevenZip) || '';
  setText('#runtime7z', seven ? shortPath(seven, 58) : '未检测到 7z.exe');
  const sevenBadge = $('#runtime7zBadge');
  if (sevenBadge) {
    sevenBadge.textContent = seven ? 'READY' : 'MISSING';
    sevenBadge.className = `badge ${seven ? 'badge-ok' : 'badge-bad'}`;
  }
  const free = state.disk ? state.disk.outputFree : 0;
  setText('#runtimeDisk', state.config ? `可用 ${formatBytes(free)} · ${shortPath(state.config.outputDir || '', 50)}` : '读取中…');
  const diskBadge = $('#runtimeDiskBadge');
  if (diskBadge) {
    const enough = free > 512 * 1024 * 1024;
    diskBadge.textContent = enough ? 'OK' : 'LOW';
    diskBadge.className = `badge ${enough ? 'badge-ok' : 'badge-warn'}`;
  }
  const webRunning = Boolean(state.web && state.web.running);
  setText('#runtimeWeb', webRunning ? webDisplayAddress() : '未启用（桌面端可选开启）');
  const webBadge = $('#runtimeWebBadge');
  if (webBadge) {
    webBadge.textContent = webRunning ? 'ONLINE' : 'OFF';
    webBadge.className = `badge ${webRunning ? 'badge-ok' : ''}`;
  }
  const total = state.disk && state.disk.outputTotal ? state.disk.outputTotal : 0;
  const usedPercent = total > 0 ? Math.max(0, Math.min(100, ((total - free) / total) * 100)) : 0;
  if ($('#sidebarDiskBar')) $('#sidebarDiskBar').style.width = `${usedPercent}%`;
  setText('#sidebarDiskPercent', total > 0 ? `${usedPercent.toFixed(0)}%` : '--');
  setText('#sidebarDiskFree', `可用 ${formatBytes(free)}`);
  setText('#sidebarDiskPath', state.config ? shortPath(state.config.outputDir || '', 18) : '—');
  setText('#aboutVersion', info.version || '1.0.24');
}

function jobForStats() {
  if (state.activeJob) return state.activeJob;
  if (state.watch && state.watch.job) return state.watch.job;
  return state.history[0] || null;
}

function renderOverview() {
  const job = jobForStats();
  const completed = job ? (job.completedFiles || 0) : 0;
  const skipped = job ? (job.skipped || 0) : 0;
  const failed = job ? (job.failed || 0) : 0;
  const bytes = job ? (job.bytesDone || 0) : 0;
  const speed = job ? (job.speed || 0) : 0;

  setText('#statCompleted', completed.toLocaleString('zh-CN'));
  setText('#statCompletedSub', job ? (state.activeJob ? '任务处理中' : '最近一次任务') : '等待任务');
  setText('#statSpeed', formatSpeed(speed));
  setText('#statSpeedSub', state.activeJob ? '实时吞吐' : '无活动任务');
  setText('#statBytes', formatBytes(bytes));
  setText('#statBytesSub', job && job.bytesTotal ? `共 ${formatBytes(job.bytesTotal)}` : '累计本次任务');
  setText('#statFailed', `${failed} / ${skipped}`);
  setText('#statFailedSub', failed > 0 ? '可查看日志定位' : '重试机制已启用');
  setText('#workspaceEngine', state.engineRunning ? '在线' : '离线');
  setText('#workspaceWorkers', state.config ? state.config.fileWorkers || 8 : 8);
  setText('#workspaceWorkerSub', `文件 / ${state.config ? state.config.archiveWorkers || 2 : 2} 归档`);
  setText('#workspaceBuffer', formatBytes(state.config ? state.config.inflightBytes || 1073741824 : 1073741824));
  renderJobSlots(['overviewJobCard'], state.activeJob);
  renderHistoryTable('#overviewHistory', state.history, 'all');
}

function createJobCard(job, container) {
  const template = $('#jobCardTemplate');
  container.innerHTML = '';
  if (!template) return;
  const fragment = template.content.cloneNode(true);
  const card = $('.job-card', fragment);
  card.dataset.jobId = job.id;
  const percent = Math.max(0, Math.min(100, Number(job.percent) || 0));
  const stateLabel = {
    running: '运行中', cancelling: '正在取消', completed: '已完成', completed_with_warnings: '已完成（有警告）', error: '失败', cancelled: '已取消', stopped: '已停止',
  }[job.state] || job.state || '运行中';
  $('.job-state-badge', card).textContent = stateLabel;
  $('.job-name', card).textContent = job.mode === 'watch' ? '实时监控任务' : job.mode === 'inplace' ? '原地下载任务' : job.mode === 'files' ? '文件下载任务' : '目录下载任务';
  $('.job-eyebrow', card).textContent = `${MODE_LABEL[job.mode] || 'JOB'} / ${String(job.id || '').slice(0, 8).toUpperCase()}`;
  $('.job-percent', card).textContent = `${percent.toFixed(0)}%`;
  const ring = $('.job-ring', card);
  ring.style.background = `conic-gradient(var(--cyan) ${percent * 3.6}deg, rgba(148,180,214,0.12) 0deg)`;
  $('.job-path span', card).textContent = job.current || job.source || '准备中…';
  $('.job-path', card).title = job.current || job.source || '';
  $('.job-progress', card).style.width = `${percent}%`;
  $('.job-files', card).textContent = `${(job.completedFiles || 0).toLocaleString('zh-CN')} / ${(job.discovered || 0).toLocaleString('zh-CN')}`;
  $('.job-bytes', card).textContent = `${formatBytes(job.bytesDone || 0)} / ${formatBytes(job.bytesTotal || 0)}`;
  $('.job-speed', card).textContent = formatSpeed(job.speed || 0);
  $('.job-eta', card).textContent = job.state === 'running' ? (job.etaText || '--') : '--';
  $('.job-failed', card).textContent = (job.failed || 0).toLocaleString('zh-CN');
  $('.job-skipped', card).textContent = (job.skipped || 0).toLocaleString('zh-CN');
  $('.job-stage', card).textContent = job.stage || '处理中';
  $('.job-elapsed', card).textContent = `已用 ${formatDuration(job.elapsedMs)}`;
  const cancel = $('.job-cancel', card);
  const terminal = ['completed', 'completed_with_warnings', 'error', 'cancelled', 'stopped'].includes(job.state);
  cancel.disabled = terminal || job.cancelling;
  cancel.addEventListener('click', () => cancelJob(job.id));
  container.appendChild(fragment);
  container.hidden = false;
}

function renderJobSlots(ids, job) {
  for (const id of ids) {
    const container = $(`#${id}`);
    if (!container) continue;
    if (!job || job.watch) {
      container.hidden = true;
      container.innerHTML = '';
    } else {
      createJobCard(job, container);
    }
  }
}

function renderWatch() {
  const watch = state.watch;
  const running = Boolean(watch && watch.running);
  const job = watch && watch.job ? watch.job : null;
  const card = $('#watchStatusCard');
  if (card) card.classList.toggle('running', running);
  setText('#watchStatusTitle', running ? '文件监控运行中' : '文件监控未启动');
  setText('#watchStatusText', running
    ? '正在监听目录变化；新文件完成写入后会自动处理。'
    : '指定一个接收目录，新文件进入后自动生成下载副本。');
  setText('#watchJobState', job ? ({ running: '监听中', stopped: '已停止', error: '异常', cancelled: '已停止' }[job.state] || job.state) : '未运行');
  setText('#watchElapsed', job ? formatDuration(job.elapsedMs) : '--');
  const start = $('#btnStartWatch');
  const stop = $('#btnStopWatch');
  const scan = $('#btnScanWatch');
  const busy = state.activeJob && !state.activeJob.watch;
  if (start) {
    start.disabled = running || Boolean(busy);
    start.classList.toggle('is-running', running);
    start.innerHTML = `<svg><use href="#i-play"/></svg>${running ? '监控运行中' : '启动监控'}`;
  }
  if (stop) stop.disabled = !running;
  if (scan) scan.disabled = !running;
  // 允许在监控运行时修改路径，保存时会重启监控并应用新路径。
  const source = $('#watchSource');
  const output = $('#watchOutput');
  if (source) source.disabled = false;
  if (output) output.disabled = false;
  setText('#watchCompleted', job ? (job.completedFiles || 0).toLocaleString('zh-CN') : '0');
  setText('#watchCompletedSub', running ? '自动增量处理' : '等待文件事件');
  setText('#watchSkipped', job ? (job.skipped || 0).toLocaleString('zh-CN') : '0');
  setText('#watchFailed', job ? (job.failed || 0).toLocaleString('zh-CN') : '0');
  setText('#watchSpeed', formatSpeed(job ? job.speed : 0));
  setText('#watchQueue', `队列 ${job ? (job.queueDepth || 0) : 0}`);
  setText('#watchProgressText', `${job ? Number(job.percent || 0).toFixed(0) : 0}%`);
  const bar = $('#watchProgressBar');
  if (bar) bar.style.width = `${job ? Math.max(0, Math.min(100, Number(job.percent) || 0)) : 0}%`;
  setText('#watchBytes', `${formatBytes(job ? job.bytesDone : 0)} / ${formatBytes(job ? job.bytesTotal : 0)}`);
  setText('#watchEta', `剩余 ${job && job.state === 'running' ? job.etaText || '--' : '--'}`);
  setText('#watchCurrent', job && job.current ? shortPath(job.current, 92) : (running ? '等待文件变化…' : '等待监控启动'));
  updateNavBadge();

  const events = state.logs.filter((entry) => job && entry.jobId === job.id).slice(-40).reverse();
  const list = $('#watchEvents');
  if (list) {
    if (!events.length) {
      list.innerHTML = `<div class="empty-state">${running ? '正在等待新的文件事件…' : '启动监控后，这里会显示实时文件事件。'}</div>`;
    } else {
      list.innerHTML = events.map((entry) => {
        const level = entry.level === 'error' ? 'error' : entry.level === 'warn' ? 'warn' : '';
        return `<div class="event-item"><span class="event-dot ${level}"></span><span class="event-text">${escapeHtml(entry.message)}</span><span class="event-time">${escapeHtml((entry.timeText || '').slice(11))}</span></div>`;
      }).join('');
    }
  }
  setText('#watchEventCount', `${events.length} EVENTS`);
}

function renderDirectory() {
  const active = state.activeJob && !state.activeJob.watch ? state.activeJob : null;
  renderJobSlots(['directoryJobCard'], active);
  const cancel = $('#btnCancelDirectory');
  if (cancel) cancel.disabled = !active;
  const chips = $('#dirFileChips');
  if (chips) {
    chips.hidden = state.dirFiles.length === 0;
    chips.innerHTML = state.dirFiles.map((file, index) => `
      <span class="file-chip"><svg><use href="#i-file"/></svg><span title="${escapeHtml(file)}">${escapeHtml(basename(file))}</span><button data-remove-file="${index}" title="移除"><svg><use href="#i-x"/></svg></button></span>
    `).join('');
    $$('[data-remove-file]', chips).forEach((button) => {
      button.addEventListener('click', () => {
        state.dirFiles.splice(Number(button.dataset.removeFile), 1);
        renderDirectory();
      });
    });
  }
  const source = $('#dirSource');
  const fileMode = state.dirFiles.length > 0;
  if (source) {
    source.disabled = fileMode;
    source.placeholder = fileMode ? `已选择 ${state.dirFiles.length} 个文件` : '选择要下载的目录或文件';
  }
  renderHistoryTable('#directoryHistory', state.history.filter((item) => item.mode === 'directory' || item.mode === 'files'), 'directory');
}

function renderInplace() {
  const active = state.activeJob && !state.activeJob.watch ? state.activeJob : null;
  renderJobSlots(['inplaceJobCard'], active && (active.mode === 'inplace' || active.mode === 'directory') ? active : null);
  const cancel = $('#btnCancelInplace');
  if (cancel) cancel.disabled = !active;
  const replace = state.inplaceMode === 'replace';
  const outputRow = $('#inplaceOutputRow');
  const confirmRow = $('#inplaceConfirmRow');
  if (outputRow) outputRow.hidden = replace;
  if (confirmRow) confirmRow.hidden = !replace;
  $$('#inplaceMode .seg-btn').forEach((button) => button.classList.toggle('active', button.dataset.inplaceMode === state.inplaceMode));
  renderHistoryTable('#inplaceHistory', state.history.filter((item) => item.mode === 'inplace'), 'inplace');
}

function resultClass(result) {
  if (result === 'completed' || result === 'completed_with_warnings') return 'done';
  if (result === 'error') return 'error';
  if (result === 'cancelled') return 'cancel';
  return 'stop';
}

function resultLabel(result) {
  return { completed: '完成', completed_with_warnings: '完成（警告）', error: '失败', cancelled: '已取消', stopped: '已停止' }[result] || result || '—';
}

function renderHistoryTable(selector, items, type) {
  const body = $(selector);
  if (!body) return;
  if (!items || !items.length) {
    body.innerHTML = `<tr class="empty-row"><td colspan="7">还没有任务记录</td></tr>`;
    return;
  }
  body.innerHTML = items.slice(0, 30).map((item) => {
    const cls = resultClass(item.state);
    const label = resultLabel(item.state);
    if (type === 'directory') {
      return `<tr>
        <td title="${escapeHtml(item.source)}"><b>${escapeHtml(shortPath(item.source, 48))}</b></td>
        <td><span class="result-pill ${cls}">${label}</span></td>
        <td>${(item.completedFiles || 0).toLocaleString('zh-CN')} / ${(item.discovered || 0).toLocaleString('zh-CN')}</td>
        <td>${(item.failed || 0).toLocaleString('zh-CN')}</td>
        <td title="跳过 / 损坏警告">${(item.skipped || 0).toLocaleString('zh-CN')} / ${(item.warningCount || 0).toLocaleString('zh-CN')}</td>
        <td>${formatBytes(item.bytesDone || 0)}</td>
        <td>${formatDuration(item.elapsedMs)}</td>
      </tr>`;
    }
    if (type === 'inplace') {
      return `<tr>
        <td title="${escapeHtml(item.source)}"><b>${escapeHtml(shortPath(item.source, 48))}</b></td>
        <td>${item.mode === 'inplace' ? '原地替换' : '安全副本'}</td>
        <td><span class="result-pill ${cls}">${label}</span></td>
        <td>${(item.completedFiles || 0).toLocaleString('zh-CN')}</td>
        <td>${(item.failed || 0).toLocaleString('zh-CN')}</td>
        <td title="跳过 / 损坏警告">${(item.skipped || 0).toLocaleString('zh-CN')} / ${(item.warningCount || 0).toLocaleString('zh-CN')}</td>
        <td>${escapeHtml(formatDate(item.finishedAt))}</td>
      </tr>`;
    }
    return `<tr>
      <td title="${escapeHtml(item.source)}"><b>${escapeHtml(basename(item.source) || shortPath(item.source, 38))}</b><br /><span class="history-path">${escapeHtml(shortPath(item.source, 52))}</span></td>
      <td>${MODE_LABEL[item.mode] || item.mode || '—'}</td>
      <td><span class="result-pill ${cls}">${label}</span></td>
      <td>${(item.completedFiles || 0).toLocaleString('zh-CN')}</td>
      <td title="跳过 / 损坏警告">${(item.skipped || 0).toLocaleString('zh-CN')} / ${(item.warningCount || 0).toLocaleString('zh-CN')}</td>
      <td>${formatDuration(item.elapsedMs)}</td>
      <td>${escapeHtml(formatDate(item.finishedAt))}</td>
    </tr>`;
  }).join('');
}

function renderHistory() {
  renderHistoryTable('#overviewHistory', state.history, 'all');
  const directoryCount = state.history.filter((item) => item.mode === 'directory' || item.mode === 'files').length;
  const inplaceCount = state.history.filter((item) => item.mode === 'inplace').length;
  const overview = $('#btnClearOverviewHistory');
  const directory = $('#btnClearDirectoryHistory');
  const inplace = $('#btnClearInplaceHistory');
  if (overview) overview.disabled = state.history.length === 0;
  if (directory) directory.disabled = directoryCount === 0;
  if (inplace) inplace.disabled = inplaceCount === 0;
}

async function clearHistory(scope) {
  const labels = {
    all: '全部任务记录',
    directory: '目录任务记录',
    inplace: '原地任务记录',
  };
  const label = labels[scope] || '任务记录';
  if (!window.confirm(`确定清空${label}吗？\n\n只清除本机历史记录，不删除输出文件。`)) return;
  try {
    await api.engine.rpc('clear_history', { scope }, 15000);
    if (scope === 'all') {
      state.history = [];
    } else if (scope === 'directory') {
      state.history = state.history.filter((item) => item.mode !== 'directory' && item.mode !== 'files');
    } else {
      state.history = state.history.filter((item) => item.mode !== 'inplace');
    }
    renderAll();
    toast(`${label}已清空。`, 'info', '已清空');
    refreshState().catch(() => {});
  } catch (error) {
    toast(error.message, 'error', '清空失败');
  }
}

function updateNavBadge() {
  const badge = $('#navWatchBadge');
  if (badge) badge.hidden = !(state.watch && state.watch.running);
  const webBadge = $('#navWebBadge');
  if (webBadge) webBadge.hidden = !(state.web && state.web.running);
}

function renderSettingsStatus() {
  if (state.settingsDirty) setText('#settingsStatus', '有未保存的修改');
}

async function refreshServiceStatus() {
  try {
    state.service = await api.service.status();
  } catch {
    state.service = { installed: false, running: false, state: 'unknown' };
  }
  renderService();
}

function renderService() {
  const service = state.service;
  const installed = Boolean(service && service.installed);
  const running = Boolean(service && service.running);
  setText('#serviceStateText', !service ? '检测中…' : running ? '运行中' : installed ? '已停止' : '未安装');
  const stateNode = $('#serviceStateText');
  if (stateNode) {
    stateNode.className = running ? 'running' : installed ? 'error' : '';
  }
  setText('#serviceStateDetail', !service
    ? '正在查询 FileUpdateService'
    : running
      ? '由 SCM 管理，崩溃后自动重启'
      : installed
        ? '服务已安装但当前未运行'
        : '安装后由 Windows 服务管理器启动');
  setText('#serviceEngineMode', state.engineMode === 'service' ? '服务模式（共享服务引擎）' : '本地模式（独立进程）');
  const install = $('#btnServiceInstall');
  if (install) install.disabled = running;
  const start = $('#btnServiceStart');
  if (start) start.disabled = !installed || running;
  const stop = $('#btnServiceStop');
  if (stop) stop.disabled = !running;
  const uninstall = $('#btnServiceUninstall');
  if (uninstall) uninstall.disabled = !installed;
}

async function serviceAction(action, label) {
  try {
    if (action === 'uninstall' && !window.confirm('卸载 FileUpdateService？桌面端将回到本地引擎模式。')) return;
    await api.service[action]();
    toast(`${label}完成。`, 'info', 'Windows 服务');
    await refreshServiceStatus();
    await refreshState();
  } catch (error) {
    toast(error.message, 'error', `${label}失败`);
  }
}

function webDisplayAddress() {
  if (!state.web || !state.web.url) return '--';
  // token 在 #fragment 中，不能在界面上展示。
  return state.web.url.split('#')[0];
}

function fillWebForm() {
  const config = state.config;
  if (!config) return;
  const setValue = (selector, value) => {
    const node = $(selector);
    if (node) node.value = value == null ? '' : value;
  };
  const setChecked = (selector, value) => {
    const node = $(selector);
    if (node) node.checked = Boolean(value);
  };
  setChecked('#webEnabled', config.webEnabled);
  setValue('#webBind', config.webBind || '127.0.0.1');
  setValue('#webPort', config.webPort || 980);
  setValue('#webToken', config.webToken || '');
  setChecked('#webAllowPathJobs', config.webAllowPathJobs !== false);
  setValue('#webMaxUpload', String(config.webMaxUploadMb || 8192));
  state.webDirty = false;
}

function renderWeb() {
  const info = state.web;
  const running = Boolean(info && info.running);
  const config = state.config || {};
  const card = $('#webStatusCard');
  if (card) card.classList.toggle('running', running);
  setText('#webStatusTitle', running ? 'Web 控制台正在运行' : 'Web 控制台未启用');
  setText('#webStatusText', running
    ? '浏览器可提交路径任务、上传文件，并实时接收 C++ 引擎的进度与日志。'
    : '开启后，可在同一台电脑或局域网浏览器中提交目录任务、上传文件并下载明文。');
  setText('#webAddress', webDisplayAddress());
  setText('#webUptime', running && info.startedAt ? `已运行 ${formatDuration(Date.now() - info.startedAt)}` : '未监听');
  const start = $('#btnWebStart');
  const stop = $('#btnWebStop');
  const open = $('#btnWebOpen');
  if (start) {
    start.disabled = running;
    start.classList.toggle('is-running', running);
    start.innerHTML = `<svg><use href="#i-play"/></svg>${running ? '服务运行中' : '启动 Web 服务'}`;
  }
  if (stop) stop.disabled = !running;
  if (open) open.disabled = !running;
  setText('#webServiceState', running ? '运行中' : '未启动');
  setText('#webBindState', config.webBind || '127.0.0.1');
  setText('#webPathState', config.webAllowPathJobs !== false ? '允许' : '仅上传');
  setText('#webUploadState', `${formatBytes((config.webMaxUploadMb || 8192) * 1024 * 1024)}`);
  updateNavBadge();
}

function collectWebForm() {
  return {
    webEnabled: $('#webEnabled').checked,
    webBind: $('#webBind').value,
    webPort: Number($('#webPort').value) || 980,
    webToken: $('#webToken').value.trim(),
    webAllowPathJobs: $('#webAllowPathJobs').checked,
    webMaxUploadMb: Number($('#webMaxUpload').value) || 8192,
  };
}

async function saveWebSettings(startAfter) {
  if (!state.engineRunning) return toast('C++ 引擎未运行', 'error');
  const patch = collectWebForm();
  if (startAfter) patch.webEnabled = true;
  try {
    await api.engine.rpc('update_config', { config: patch }, 15000);
    state.config = { ...(state.config || {}), ...patch };
    state.webDirty = false;
    const info = await api.web.restart();
    state.web = info && info.running ? info : null;
    renderAll();
    toast(patch.webEnabled ? 'Web 服务已应用。' : 'Web 服务已停止。', 'info', 'Web 访问');
  } catch (error) {
    toast(error.message, 'error', 'Web 服务操作失败');
  }
}

async function stopWebService() {
  try {
    await api.web.stop();
    state.web = null;
    await api.engine.rpc('update_config', { config: { webEnabled: false } }, 10000);
    if (state.config) state.config.webEnabled = false;
    renderWeb();
    toast('Web 服务已停止。', 'info', 'Web 访问');
  } catch (error) {
    toast(error.message, 'error', '停止失败');
  }
}

async function restartEngineFromUi() {
  try {
    await api.engine.restart();
    toast('C++ 引擎已重启。', 'info', '引擎');
    await refreshState();
    await loadLogs();
  } catch (error) {
    toast(error.message, 'error', '重启失败');
  }
}

async function copyWebUrl() {
  if (!state.web || !state.web.url) return toast('Web 服务未运行', 'warn');
  try {
    await navigator.clipboard.writeText(state.web.url);
    toast('带令牌的访问地址已复制。', 'info', '已复制');
  } catch {
    const area = document.createElement('textarea');
    area.value = state.web.url;
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
    toast('访问地址已复制。', 'info', '已复制');
  }
}

function generateWebToken() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const token = Array.from(bytes).map((byte) => byte.toString(16).padStart(2, '0')).join('');
  $('#webToken').value = token;
  state.webDirty = true;
  toast('已生成新令牌，保存后生效。', 'info', '访问令牌');
}

function fillSettings() {
  const config = state.config;
  if (!config) return;
  const setValue = (selector, value) => {
    const node = $(selector);
    if (node) node.value = value == null ? '' : value;
  };
  const setChecked = (selector, value) => {
    const node = $(selector);
    if (node) node.checked = Boolean(value);
  };
  setValue('#setFileWorkers', config.fileWorkers || 8);
  setText('#setFileWorkersValue', config.fileWorkers || 8);
  setValue('#setArchiveWorkers', config.archiveWorkers || 2);
  setText('#setArchiveWorkersValue', config.archiveWorkers || 2);
  setValue('#setInflight', String(config.inflightBytes || 1073741824));
  setValue('#setQueue', String(config.queueCapacity || 8192));
  setValue('#setRetry', String(config.retryCount == null ? 2 : config.retryCount));
  setChecked('#setIncludeArchives', config.includeArchives);
  setChecked('#setPreserveTimestamps', config.preserveTimestamps);
  setChecked('#setSkipExisting', config.skipExisting);
  setChecked('#setVerifyHash', config.verifyHash);
  setChecked('#setContentCheck', config.contentCheck !== false);
  setChecked('#setKeepFolder', config.keepArchiveFolder);
  setChecked('#setNested', config.archiveNested);
  setChecked('#setInplaceBackup', config.inplaceBackup);
  setValue('#setMinFree', config.minFreeSpaceMb == null ? 512 : config.minFreeSpaceMb);
  setValue('#set7z', config.archiveTool || '');
  setValue('#setRar', config.rarTool || '');
  setChecked('#setAutoStartWatch', config.autoStartWatch);
  setChecked('#setWatchScanOnStart', config.watchScanOnStart !== false);
  setValue('#setWatchDebounce', String(config.watchDebounceMs || 1200));
  setChecked('#setLaunchAtLogin', config.launchAtLogin);
  setChecked('#setMinimizeToTray', config.minimizeToTray);
  setChecked('#setCloseToTray', config.closeToTray);
  setChecked('#setContextMenu', config.contextMenu);
  setChecked('#setContextMenuCopy', config.contextMenuCopy);
  setText('#contextMenuBehaviorText', config.contextMenuCopy
    ? '右键目录或文件，生成安全副本到默认输出目录，不覆盖源文件；右下角显示进度'
    : '右键目录或文件，就地把源文件覆盖为明文；不可撤销，右下角显示进度');
  setChecked('#setDebugLog', config.logDebug);
  setText('#settingsDataPath', state.info?.dataDir || '');
  setText('#settingsServiceDataPath', state.info?.serviceDataDir || '安装目录\\data');
  setText('#settingsLogPath', state.info?.logsDir || '');
  setText('#tool7zStatus', config.resolved7z ? `已检测：${config.resolved7z}` : '未检测到，请指定 7z.exe');
  setText('#toolRarStatus', config.resolvedRar ? `已检测：${config.resolvedRar}` : '未安装；.rar 将输出为 .zip');
  $$('#themeSwitch .seg-btn').forEach((button) => {
    button.classList.toggle('active', button.dataset.themeValue === state.selectedTheme);
  });
  markSettingsClean();
  updateSettingsSummary();
}

function collectSettings() {
  return {
    fileWorkers: Number($('#setFileWorkers').value),
    archiveWorkers: Number($('#setArchiveWorkers').value),
    inflightBytes: Number($('#setInflight').value),
    queueCapacity: Number($('#setQueue').value),
    retryCount: Number($('#setRetry').value),
    includeArchives: $('#setIncludeArchives').checked,
    preserveTimestamps: $('#setPreserveTimestamps').checked,
    skipExisting: $('#setSkipExisting').checked,
    verifyHash: $('#setVerifyHash').checked,
    contentCheck: $('#setContentCheck').checked,
    keepArchiveFolder: $('#setKeepFolder').checked,
    archiveNested: $('#setNested').checked,
    inplaceBackup: $('#setInplaceBackup').checked,
    minFreeSpaceMb: Number($('#setMinFree').value) || 0,
    archiveTool: $('#set7z').value.trim(),
    rarTool: $('#setRar').value.trim(),
    autoStartWatch: $('#setAutoStartWatch').checked,
    watchScanOnStart: $('#setWatchScanOnStart').checked,
    watchDebounceMs: Number($('#setWatchDebounce').value) || 1200,
    launchAtLogin: $('#setLaunchAtLogin').checked,
    minimizeToTray: $('#setMinimizeToTray').checked,
    closeToTray: $('#setCloseToTray').checked,
    contextMenu: $('#setContextMenu').checked,
    contextMenuCopy: $('#setContextMenuCopy').checked,
    logDebug: $('#setDebugLog').checked,
    theme: state.selectedTheme,
  };
}

function appendLog(entry) {
  state.logs.push(entry);
  if (state.logs.length > 3600) {
    state.logs.splice(0, state.logs.length - 3000);
    renderLogs();
    return;
  }
  if (logMatches(entry)) appendLogRow(entry);
  updateLogCount();
}

function logMatches(entry) {
  const search = ($('#logSearch') && $('#logSearch').value || '').trim().toLowerCase();
  const level = $('#logLevel') ? $('#logLevel').value : 'all';
  if (level !== 'all' && entry.level !== level) return false;
  if (search && !(`${entry.message} ${entry.jobId}`).toLowerCase().includes(search)) return false;
  return true;
}

function appendLogRow(entry) {
  const list = $('#logList');
  if (!list) return;
  const empty = $('.log-empty', list);
  if (empty) empty.remove();
  const row = document.createElement('div');
  row.className = 'log-row';
  row.dataset.level = entry.level || 'info';
  const time = (entry.timeText || '').slice(11) || '--:--:--';
  row.innerHTML = `<span class="log-time">${escapeHtml(time)}</span><span class="log-level ${escapeHtml(entry.level || 'info')}">${escapeHtml((entry.level || 'info').toUpperCase())}</span><span class="log-message">${entry.jobId ? `<span class="job-tag">${escapeHtml(String(entry.jobId).slice(0, 8))}</span>` : ''}${escapeHtml(entry.message)}</span>`;
  list.appendChild(row);
  if (!state.logPaused) list.scrollTop = list.scrollHeight;
  updateLogCount();
}

function renderLogs() {
  const list = $('#logList');
  if (!list) return;
  const visible = state.logs.filter(logMatches);
  if (!visible.length) {
    list.innerHTML = `<div class="log-empty">${state.logs.length ? '没有符合筛选条件的日志' : '等待引擎日志…'}</div>`;
  } else {
    list.innerHTML = visible.map((entry) => {
      const time = (entry.timeText || '').slice(11) || '--:--:--';
      return `<div class="log-row" data-level="${escapeHtml(entry.level || 'info')}"><span class="log-time">${escapeHtml(time)}</span><span class="log-level ${escapeHtml(entry.level || 'info')}">${escapeHtml((entry.level || 'info').toUpperCase())}</span><span class="log-message">${entry.jobId ? `<span class="job-tag">${escapeHtml(String(entry.jobId).slice(0, 8))}</span>` : ''}${escapeHtml(entry.message)}</span></div>`;
    }).join('');
  }
  updateLogCount();
  if (!state.logPaused) list.scrollTop = list.scrollHeight;
}

function updateLogCount() {
  setText('#logCount', `${state.logs.filter(logMatches).length.toLocaleString('zh-CN')} 条`);
}

function renderWarnings() {
  const card = $('#warningCard');
  if (!card) return;
  const active = state.activeJob;
  const latest = (state.history || []).find((item) => (item.warningCount || 0) > 0);
  const job = active && (active.warningCount || 0) > 0 ? active : latest;
  const items = job && Array.isArray(job.warnings) ? job.warnings : [];
  card.hidden = items.length === 0;
  if (!items.length) return;
  setText('#warningCount', `${job.warningCount || items.length} 个`);
  $('#warningList').innerHTML = items.map((item) => `
    <div class="warning-row">
      <div>
        <div class="warning-path">${escapeHtml(item.path || '')}</div>
        <div class="warning-reason">${escapeHtml(item.reason || '源文件损坏')}${item.head ? ` · head=${escapeHtml(item.head)}` : ''}</div>
      </div>
      <div class="warning-actions">
        <button type="button" class="btn btn-ghost" data-warning-open="${escapeHtml(item.path || '')}">打开位置</button>
        <button type="button" class="btn btn-ghost" data-warning-copy="${escapeHtml(item.path || '')}">复制路径</button>
      </div>
    </div>`).join('');
}

async function loadLogs() {
  try {
    const data = await api.engine.rpc('get_logs', { limit: 1200 }, 15000);
    state.logs = (data.logs || []).slice(-3000);
    renderLogs();
    renderWatch();
  } catch {
    // ignore
  }
}

async function cancelJob(id) {
  try {
    await api.engine.rpc('cancel_job', { jobId: id }, 10000);
    toast('正在取消任务，已开始的压缩包会安全清理临时目录。', 'warn', '取消中');
  } catch (error) {
    toast(error.message, 'error', '取消失败');
  }
}

async function chooseFolder(inputSelector, options = {}) {
  const input = $(inputSelector);
  const selected = await api.dialog.chooseFolder({
    title: options.title || '选择目录',
    defaultPath: input && input.value ? input.value : undefined,
  });
  if (!selected) return null;
  if (input) input.value = selected;
  if (input) input.dispatchEvent(new Event('input', { bubbles: true }));
  return selected;
}

function saveLocal(selector, key) {
  const input = $(selector);
  if (!input) return;
  input.addEventListener('input', () => {
    localStorage.setItem(key, input.value);
  });
}

async function startWatch() {
  if (!state.engineRunning) return toast('C++ 引擎未运行', 'error');
  const source = $('#watchSource').value.trim();
  const output = $('#watchOutput').value.trim();
  if (!source || !output) return toast('请填写接收目录和输出目录', 'warn');
  const scanOnStart = $('#watchScanOnStart').checked;
  const save = $('#watchAutoRestart').checked;
  try {
    await api.engine.rpc('update_config', {
      config: { sourceDir: source, outputDir: output, watchScanOnStart: scanOnStart, autoStartWatch: save },
    }, 15000);
    const result = await api.engine.rpc('start_watch', { source, output, scanOnStart }, 30000);
    state.watch = { running: true, job: result.job };
    state.config = { ...(state.config || {}), sourceDir: source, outputDir: output, watchScanOnStart: scanOnStart, autoStartWatch: save };
    renderAll();
    toast('监控已启动，正在监听目录变化。', 'info', '文件监控');
  } catch (error) {
    toast(error.message, 'error', '启动监控失败');
  }
}

async function stopWatch() {
  try {
    await api.engine.rpc('stop_watch', {}, 60000);
    state.watch = state.watch ? { ...state.watch, running: false } : null;
    renderAll();
    await refreshState();
    toast('监控已停止。', 'info', '文件监控');
  } catch (error) {
    toast(error.message, 'error', '停止监控失败');
  }
}

async function startDirectoryJob() {
  if (!state.engineRunning) return toast('C++ 引擎未运行', 'error');
  const output = $('#dirOutput').value.trim();
  const files = state.dirFiles;
  const source = $('#dirSource').value.trim();
  if (!output) return toast('请选择输出目录', 'warn');
  if (!files.length && !source) return toast('请选择源目录或文件', 'warn');
  const options = {
    includeArchives: $('#dirIncludeArchives').checked,
    keepArchiveFolder: $('#dirKeepFolder').checked,
  };
  const resetResume = $('#dirResetResume').checked;
  try {
    const validation = files.length
      ? { valid: true }
      : await api.engine.rpc('validate', { source, output, inplace: false }, 10000);
    if (!validation.valid) {
      setText('#dirValidation', validation.error || '路径校验失败');
      $('#dirValidation').className = 'field-hint error';
      toast(validation.error || '路径校验失败', 'error', '无法开始');
      return;
    }
    setText('#dirValidation', '任务已提交，正在扫描目录…');
    $('#dirValidation').className = 'field-hint ok';
    const payload = files.length
      ? { mode: 'files', files, output, resetResume, options }
      : { mode: 'directory', source, output, resetResume, options };
    const result = await api.engine.rpc('start_job', payload, 30000);
    state.activeJob = result.job;
    renderAll();
    toast('任务已开始，切换页面不会中断处理。', 'info', '目录下载');
  } catch (error) {
    toast(error.message, 'error', '启动失败');
  }
}

async function startInplaceJob() {
  if (!state.engineRunning) return toast('C++ 引擎未运行', 'error');
  const source = $('#inplaceSource').value.trim();
  if (!source) return toast('请选择目录或文件', 'warn');
  const replace = state.inplaceMode === 'replace';
  const output = $('#inplaceOutput').value.trim();
  if (!replace && !output) return toast('请选择安全副本的输出目录', 'warn');
  if (replace && !$('#inplaceConfirm').checked) return toast('请勾选“我确认要替换源文件”', 'warn');
  const mode = replace ? 'inplace' : 'directory';
  try {
    const validation = await api.engine.rpc('validate', { source, output: replace ? source : output, inplace: replace }, 10000);
    if (!validation.valid) {
      toast(validation.error || '路径校验失败', 'error', '无法开始');
      return;
    }
    const result = await api.engine.rpc('start_job', {
      mode,
      source,
      output: replace ? source : output,
      options: { includeArchives: true },
    }, 30000);
    state.activeJob = result.job;
    renderAll();
    if (replace) {
      toast('原地处理已开始。请保持应用运行，完成后会通知你。', 'warn', '原地下载');
    } else {
      toast('安全副本任务已开始。', 'info', '原地下载');
    }
  } catch (error) {
    toast(error.message, 'error', '启动失败');
  }
}

async function saveWatchDefaults() {
  const source = $('#watchSource').value.trim();
  const output = $('#watchOutput').value.trim();
  try {
    await api.engine.rpc('update_config', {
      config: {
        sourceDir: source,
        outputDir: output,
        watchScanOnStart: $('#watchScanOnStart').checked,
        autoStartWatch: $('#watchAutoRestart').checked,
      },
    }, 15000);
    state.config = { ...(state.config || {}), sourceDir: source, outputDir: output };
    if (state.watch && state.watch.running) {
      await api.engine.rpc('stop_watch', {}, 15000).catch(() => {});
      const result = await api.engine.rpc('start_watch', {
        source,
        output,
        scanOnStart: $('#watchScanOnStart').checked,
      }, 30000);
      state.watch = { running: true, job: result.job };
      toast('监控目录已保存，监控已按新路径重启。', 'info', '已保存');
    } else {
      toast('监控目录已保存为默认值。', 'info', '已保存');
    }
    await refreshState();
  } catch (error) {
    toast(error.message, 'error', '保存失败');
  }
}

async function saveSettings(event) {
  if (event) event.preventDefault();
  try {
    const settings = collectSettings();
    await api.engine.rpc('update_config', { config: settings }, 20000);
    if (state.info && state.info.isPackaged) {
      await api.app.setLogin(settings.launchAtLogin);
      await api.app.setContextMenu(settings.contextMenu);
    } else if (settings.contextMenu) {
      toast('开发模式不会写入资源管理器右键菜单。', 'warn', '提示');
    }
    await api.app.setCloseBehavior(settings.closeToTray);
    state.config = { ...(state.config || {}), ...settings };
    applyTheme(settings.theme, false);
    markSettingsClean();
    updateSettingsSummary();
    toast('设置已保存并生效。', 'info', '设置');
    await refreshState();
  } catch (error) {
    toast(error.message, 'error', '保存设置失败');
  }
}

async function exportLogs() {
  const content = state.logs.filter(logMatches).map((entry) => `[${entry.timeText}][${entry.level}]${entry.jobId ? `[${entry.jobId}]` : ''} ${entry.message}`).join('\r\n');
  const date = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  try {
    const file = await api.dialog.saveText({
      title: '导出运行日志',
      defaultPath: `FileUpdate-log-${date}.txt`,
      content,
    });
    if (file) toast('日志已导出。', 'info', '导出成功');
  } catch (error) {
    toast(error.message, 'error', '导出失败');
  }
}

function setupDrop() {
  let dragDepth = 0;
  const overlay = $('#dropOverlay');
  const show = () => overlay && overlay.classList.add('show');
  const hide = () => overlay && overlay.classList.remove('show');
  document.addEventListener('dragenter', (event) => {
    if (!event.dataTransfer || !Array.from(event.dataTransfer.types || []).includes('Files')) return;
    event.preventDefault();
    dragDepth += 1;
    show();
  });
  document.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  document.addEventListener('dragleave', (event) => {
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) hide();
  });
  document.addEventListener('drop', async (event) => {
    event.preventDefault();
    dragDepth = 0;
    hide();
    const files = Array.from(event.dataTransfer ? event.dataTransfer.files : []);
    const paths = [];
    for (const file of files) {
      const path = file.path || api.getPathForFile(file);
      if (path) paths.push(path);
    }
    if (!paths.length) {
      toast('没有读取到文件路径，请使用“浏览”按钮选择。', 'warn', '拖入失败');
      return;
    }
    if (paths.length === 1) {
      const stat = await api.fs.stat(paths[0]);
      if (stat.isDirectory) {
        state.dirFiles = [];
        $('#dirSource').value = paths[0];
        localStorage.setItem('fu.dirSource', paths[0]);
        if (!$('#dirOutput').value) {
          $('#dirOutput').value = (state.config && state.config.outputDir) || '';
        }
        navigate('directory');
        toast('目录已载入，确认输出位置后开始下载。', 'info', '已选择目录');
        return;
      }
    }
    state.dirFiles = paths;
    navigate('directory');
    if (!$('#dirOutput').value) $('#dirOutput').value = (state.config && state.config.outputDir) || '';
    renderDirectory();
    toast(`已选择 ${paths.length} 个文件，确认输出目录后开始。`, 'info', '已选择文件');
  });
}

const UPDATE_PHASE_LABEL = {
  available: '可更新',
  downloading: '下载中',
  verifying: '校验中',
  ready: '已就绪',
  staged: '已暂存',
  installing: '安装中',
  error: '失败',
};

function showUpdateNode(selector, visible) {
  const node = $(selector);
  if (node) node.hidden = !visible;
}

function updateStatusText(update) {
  if (!update) return '';
  if (update.phase === 'checking') return '正在检查…';
  if (update.phase === 'installing') return '正在安装更新…';
  if (update.phase === 'error') return '更新失败';
  if (update.lastResult && !update.lastResult.ok && !update.lastResult.acknowledged && !update.hasUpdate) {
    return '上次更新未完成';
  }
  if (!update.latest) return '';
  if (!update.hasUpdate) return `已是最新版本 v${update.current}`;
  if (update.phase === 'downloading') {
    const percent = Math.round((update.progress && update.progress.percent) || 0);
    return `正在下载 v${update.latest} · ${percent}%`;
  }
  if (update.phase === 'verifying') return `正在校验 v${update.latest}`;
  if (update.phase === 'ready') return `v${update.latest} 已下载并验证`;
  if (update.phase === 'staged') return `v${update.latest} 已暂存，待手动替换`;
  return `发现新版本 v${update.latest}`;
}

function renderUpdate(status) {
  if (status) state.update = status;
  const update = state.update;
  const panel = $('#updatePanel');
  if (!panel) return;
  if (!update) {
    panel.hidden = true;
    return;
  }

  const lastResult = update.lastResult || null;
  const staleFailure = Boolean(lastResult && !lastResult.ok && !lastResult.acknowledged && !update.hasUpdate);
  const activePhase = ['available', 'downloading', 'verifying', 'ready', 'staged', 'installing', 'error'].includes(update.phase);
  const dismissed = update.phase === 'available' && state.updateDismissed === update.latest;
  const visible = (Boolean(update.hasUpdate && activePhase) || staleFailure) && !dismissed;
  panel.hidden = !visible;

  setText('#updateStatus', updateStatusText(update));
  if (!visible) return;

  const retryLast = staleFailure && lastResult
    && lastResult.sha256
    && (lastResult.kind === 'msi' || lastResult.kind === 'nsis');
  const targetVersion = update.latest || (lastResult && lastResult.targetVersion) || '';
  const kindLabel = staleFailure
    ? ((lastResult && lastResult.kind) || update.kindLabel || '')
    : (update.kindLabel || (lastResult && lastResult.kind) || '');

  setText('#updateTitle', staleFailure ? '上次更新未完成' : `发现新版本 v${targetVersion}`);
  const subtitle = staleFailure
    ? `目标版本 v${targetVersion} · ${kindLabel} · 可重新校验后重试`
    : `当前 v${update.current} → v${targetVersion} · ${kindLabel}`
      + (update.asset ? ` · ${formatBytes(update.asset.size)}` : '');
  setText('#updateSubtitle', subtitle);
  setText('#updatePhase', staleFailure ? '需处理' : (UPDATE_PHASE_LABEL[update.phase] || 'UPDATE'));

  const notesWrap = $('#updateNotesWrap');
  if (notesWrap) notesWrap.hidden = staleFailure;
  setText('#updateNotes', staleFailure ? '' : (update.notes || '本次发布没有提供更新说明。'));

  const progress = update.progress || {};
  const showProgress = update.phase === 'downloading' || update.phase === 'verifying';
  showUpdateNode('#updateProgressWrap', showProgress);
  if (showProgress) {
    const percent = Math.max(0, Math.min(100, Number(progress.percent) || 0));
    const bar = $('#updateProgressBar');
    if (bar) bar.style.width = `${percent}%`;
    setText('#updateProgressText', `${Math.round(percent)}% · ${formatBytes(progress.received || 0)} / ${formatBytes(progress.total || 0)}`);
    setText('#updateProgressMeta', update.phase === 'downloading'
      ? formatSpeed(progress.bytesPerSecond || 0)
      : '正在校验 SHA-256 / 代码签名');
  }

  const verification = update.verification || null;
  const verifyNode = $('#updateVerify');
  if (verifyNode) {
    verifyNode.hidden = !verification;
    if (verification) {
      verifyNode.textContent = verification.staged
        ? `ZIP SHA-256 ${String(verification.sha256 || '').slice(0, 20)}… 已匹配 · `
          + `包内 FileUpdate.exe 签名 ${verification.trusted ? '证书受本机信任' : '固定指纹匹配'}`
        : `SHA-256 ${String(verification.sha256 || '').slice(0, 20)}… 已匹配 · `
          + `签名 ${verification.trusted ? '证书受本机信任' : '固定指纹匹配（证书链未受信任）'}`;
    }
  }

  const warnings = [update.warning, verification && verification.warning]
    .filter((value, index, list) => value && list.indexOf(value) === index);
  if (update.phase === 'staged' && update.stagedDir) {
    warnings.push(`已校验并解压到暂存目录：${update.stagedDir}。请先退出 FileUpdate，备份程序目录；`
      + `再把暂存目录内容覆盖到 ${update.installRoot || '程序目录'}；保留 FileUpdate-Data，`
      + '最后启动 FileUpdatePortable.exe。客户端不会自动替换正在运行的程序。');
  } else if (update.phase === 'ready' && !update.canAutoInstall) {
    warnings.push('便携版不会自动替换正在运行的程序：请先退出 FileUpdate，备份后手动替换，并保留 FileUpdate-Data。');
  }
  const warningNode = $('#updateWarning');
  if (warningNode) {
    warningNode.hidden = warnings.length === 0;
    warningNode.textContent = warnings.join('；');
  }

  const errorNode = $('#updateError');
  if (errorNode) {
    const errorText = staleFailure
      ? `上次安装失败：${lastResult.message || '未返回原因'}（退出码 ${lastResult.exitCode || '未知'}）`
      : (update.error || '');
    errorNode.hidden = !errorText;
    errorNode.textContent = errorText;
  }

  const busy = Boolean(update.busy) || ['downloading', 'verifying', 'installing'].includes(update.phase);
  const verified = Boolean(update.verified || retryLast);
  const canDownload = Boolean(update.hasUpdate && update.canDownload && !verified && !busy
    && (update.phase === 'available' || update.phase === 'error'));
  const canInstall = Boolean(!busy && (update.phase === 'ready' || update.phase === 'error')
    && update.canAutoInstall && update.verified)
    || Boolean(retryLast && !busy);
  const canCancel = update.phase === 'downloading';
  const showFolder = Boolean(update.updatesDir && (verified || update.phase === 'error' || staleFailure));
  const showLog = Boolean(update.logPath || (lastResult && lastResult.logPath) || staleFailure || update.phase === 'error');
  const showPage = Boolean(update.pageUrl && update.hasUpdate && (update.manualOnly || !update.canDownload));

  showUpdateNode('#btnUpdateDownload', canDownload);
  showUpdateNode('#btnUpdateInstall', canInstall);
  showUpdateNode('#btnUpdateCancel', canCancel);
  showUpdateNode('#btnUpdateFolder', showFolder);
  showUpdateNode('#btnUpdateLog', showLog);
  showUpdateNode('#btnUpdatePage', showPage);
  showUpdateNode('#btnUpdateLater', !busy || update.phase === 'downloading');

  const downloadButton = $('#btnUpdateDownload');
  if (downloadButton) downloadButton.disabled = busy;
  const installButton = $('#btnUpdateInstall');
  if (installButton) {
    installButton.disabled = busy;
    installButton.innerHTML = retryLast
      ? '<svg><use href="#i-refresh"/></svg>重试安装'
      : '<svg><use href="#i-shield-check"/></svg>安装并重启';
  }
  const laterButton = $('#btnUpdateLater');
  if (laterButton) {
    laterButton.disabled = busy;
    laterButton.textContent = staleFailure ? '关闭' : '稍后';
  }
}

function handleUpdateResult(result) {
  if (!result) return;
  if (!result.ok) {
    if (result.cancelled) return;
    toast(result.error || '更新操作未完成', 'error', '更新');
    return;
  }
  renderUpdate(result);
}

function bindUpdateEvents() {
  $('#btnCheckUpdate')?.addEventListener('click', async () => {
    const status = $('#updateStatus');
    if (status) status.textContent = '正在检查…';
    try {
      const result = await api.app.checkUpdate();
      if (!result || !result.ok) {
        if (status) status.textContent = '检查更新失败';
        toast(`检查更新失败：${result && result.error ? result.error : '网络不可用'}`, 'warn', '检查更新');
        return;
      }
      renderUpdate(result);
      if (!result.hasUpdate) {
        toast(`当前已是最新版本 v${result.current}`, 'info', '检查更新');
        return;
      }
      toast(`发现新版本 v${result.latest}`, 'info', '检查更新');
      if (result.manualOnly) {
        toast(result.thumbprintError || result.assetError || '当前安装类型没有可自动安装的更新包', 'warn', '需要手动下载');
      }
    } catch (error) {
      if (status) status.textContent = '检查更新失败';
      toast(error.message, 'error', '检查更新');
    }
  });

  $('#btnUpdateDownload')?.addEventListener('click', async () => {
    try {
      const result = await api.app.downloadUpdate();
      handleUpdateResult(result);
      if (result && result.ok) {
        toast(result.canAutoInstall
          ? '更新包已下载并验证，可以安装。'
          : (result.stagedDir
            ? '更新包已校验并解压到暂存目录，请按提示退出后手动替换。'
            : '更新包已下载并验证，请按提示手动替换。'), 'info', '更新');
      }
    } catch (error) {
      toast(error.message, 'error', '更新下载失败');
    }
  });

  $('#btnUpdateInstall')?.addEventListener('click', async () => {
    const update = state.update || {};
    const last = update.lastResult || {};
    const useRetry = !update.verified && Boolean(last.sha256 && last.ok === false);
    const detail = [
      `当前版本：${update.current || ''}`,
      `目标版本：${update.latest || last.targetVersion || ''}`,
      `安装类型：${update.kindLabel || last.kind || ''}`,
      '',
      '安装会退出应用并停止本地引擎/服务，正在运行的任务会被中断。',
      '安装失败时更新包会保留，可再次重试；当前版本不提供自动回滚到旧版本。',
    ].join('\n');
    if (!window.confirm(`${detail}\n\n继续安装并重启？`)) return;
    try {
      const result = useRetry
        ? await api.app.retryUpdateInstall()
        : await api.app.installUpdate();
      if (!result || !result.ok) {
        if (result && result.cancelled) return;
        toast((result && result.error) || '安装未启动', 'error', '更新');
        return;
      }
      toast('安装程序已启动，应用即将退出并完成更新…', 'info', '更新');
      ['btnUpdateDownload', 'btnUpdateInstall', 'btnUpdateCancel', 'btnUpdateLater'].forEach((selector) => {
        const node = $(selector);
        if (node) node.disabled = true;
      });
    } catch (error) {
      toast(error.message, 'error', '更新安装失败');
    }
  });

  $('#btnUpdateCancel')?.addEventListener('click', async () => {
    try {
      const result = await api.app.cancelUpdate();
      toast((result && result.message) || '正在取消下载…', 'info', '更新');
    } catch (error) {
      toast(error.message, 'error', '取消失败');
    }
  });

  $('#btnUpdateFolder')?.addEventListener('click', () => api.app.openUpdateFolder().catch(() => {}));
  $('#btnUpdateLog')?.addEventListener('click', () => api.app.openUpdateLog().catch(() => {}));
  $('#btnUpdatePage')?.addEventListener('click', () => {
    const update = state.update || {};
    if (update.pageUrl) api.shell.openExternal(update.pageUrl);
  });
  $('#btnUpdateLater')?.addEventListener('click', () => {
    const update = state.update || {};
    if (update.phase === 'available' && update.latest) {
      state.updateDismissed = update.latest;
    }
    const panel = $('#updatePanel');
    if (panel) panel.hidden = true;
    setText('#updateStatus', update.hasUpdate ? `已选择稍后更新到 v${update.latest}` : '');
  });

  api.app.onUpdateStatus((status) => renderUpdate(status));
}

function bindEvents() {
  $$('.nav-item').forEach((item) => item.addEventListener('click', () => navigate(item.dataset.nav)));
  $$('[data-nav]').forEach((item) => {
    if (item.classList.contains('nav-item')) return;
    item.addEventListener('click', (event) => {
      event.preventDefault();
      navigate(item.dataset.nav);
    });
  });
  $$('[data-quick]').forEach((item) => item.addEventListener('click', () => navigate(item.dataset.quick)));
  $('#btnMinimize')?.addEventListener('click', () => api.window.minimize());
  $('#btnMaximize')?.addEventListener('click', () => api.window.toggleMaximize());
  $('#btnClose')?.addEventListener('click', () => api.window.close());
  $('.titlebar')?.addEventListener('dblclick', (event) => {
    if (!event.target.closest('button')) api.window.toggleMaximize();
  });
  api.window.onMaximized((maximized) => {
    const use = $('#btnMaximize use');
    if (use) use.setAttribute('href', maximized ? '#i-maximize' : '#i-maximize');
  });

  $('#btnRefresh')?.addEventListener('click', async () => {
    await refreshState();
    await loadLogs();
    toast('状态已刷新。', 'info');
  });
  $('#btnTheme')?.addEventListener('click', () => {
    const next = state.selectedTheme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    if (state.config) state.config.theme = next;
  });

  $('#heroStartDirectory')?.addEventListener('click', () => navigate('directory'));
  $('#heroStartWatch')?.addEventListener('click', () => navigate('watch'));
  $('#heroOpenWeb')?.addEventListener('click', () => navigate('web'));

  $('#watchBrowseSource')?.addEventListener('click', () => chooseFolder('#watchSource', { title: '选择监控接收目录' }));
  $('#watchBrowseOutput')?.addEventListener('click', () => chooseFolder('#watchOutput', { title: '选择下载输出目录' }));
  $('#btnStartWatch')?.addEventListener('click', startWatch);
  $('#btnStopWatch')?.addEventListener('click', stopWatch);
  $('#btnScanWatch')?.addEventListener('click', async () => {
    try {
      await api.engine.rpc('scan_watch_now', {}, 10000);
      toast('已提交补扫请求。', 'info', '文件监控');
    } catch (error) {
      toast(error.message, 'error', '补扫失败');
    }
  });
  $('#btnSaveWatch')?.addEventListener('click', saveWatchDefaults);
  $('#btnOpenWatchOutput')?.addEventListener('click', () => {
    const target = $('#watchOutput').value.trim() || (state.config && state.config.outputDir);
    if (target) api.shell.openPath(target);
  });

  $('#dirBrowseSource')?.addEventListener('click', () => {
    state.dirFiles = [];
    chooseFolder('#dirSource', { title: '选择源目录' }).then((selected) => {
      if (selected) {
        state.dirFiles = [];
        renderDirectory();
      }
    });
  });
  $('#dirBrowseOutput')?.addEventListener('click', () => chooseFolder('#dirOutput', { title: '选择输出目录' }));
  $('#dirChooseFiles')?.addEventListener('click', async () => {
    const files = await api.dialog.chooseFiles({ title: '选择要下载的文件' });
    if (files && files.length) {
      state.dirFiles = files;
      renderDirectory();
    }
  });
  $('#btnStartDirectory')?.addEventListener('click', startDirectoryJob);
  $('#btnCancelDirectory')?.addEventListener('click', () => state.activeJob && cancelJob(state.activeJob.id));
  $('#dirSource')?.addEventListener('input', () => {
    if ($('#dirSource').value.trim()) state.dirFiles = [];
    renderDirectory();
  });

  $$('#inplaceMode .seg-btn').forEach((button) => {
    button.addEventListener('click', () => {
      state.inplaceMode = button.dataset.inplaceMode;
      localStorage.setItem('fu.inplaceMode', state.inplaceMode);
      renderInplace();
    });
  });
  $('#inplaceBrowseSource')?.addEventListener('click', () => chooseFolder('#inplaceSource', { title: '选择目录' }));
  $('#inplaceChooseFile')?.addEventListener('click', async () => {
    const files = await api.dialog.chooseFiles({ title: '选择要处理的文件' });
    if (files && files[0]) {
      $('#inplaceSource').value = files[0];
      localStorage.setItem('fu.inplaceSource', files[0]);
    }
  });
  $('#inplaceBrowseOutput')?.addEventListener('click', () => chooseFolder('#inplaceOutput', { title: '选择安全副本输出目录' }));
  $('#btnStartInplace')?.addEventListener('click', startInplaceJob);
  $('#btnCancelInplace')?.addEventListener('click', () => state.activeJob && cancelJob(state.activeJob.id));
  $('#btnContextMenu')?.addEventListener('click', () => {
    navigate('settings');
    setTimeout(() => {
      const toggle = $('#setContextMenu');
      if (toggle) {
        toggle.focus();
        toggle.closest('.toggle-row')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 150);
  });

  saveLocal('#dirSource', 'fu.dirSource');
  saveLocal('#dirOutput', 'fu.dirOutput');
  saveLocal('#inplaceSource', 'fu.inplaceSource');
  saveLocal('#inplaceOutput', 'fu.inplaceOutput');
  saveLocal('#watchSource', 'fu.watchSource');
  saveLocal('#watchOutput', 'fu.watchOutput');

  $('#warningList')?.addEventListener('click', (event) => {
    const open = event.target.closest('[data-warning-open]');
    if (open) {
      api.shell.revealPath(open.getAttribute('data-warning-open'));
      return;
    }
    const copy = event.target.closest('[data-warning-copy]');
    if (copy) {
      const value = copy.getAttribute('data-warning-copy') || '';
      navigator.clipboard?.writeText(value).then(
        () => toast('路径已复制。', 'info', '已复制'),
        () => toast('复制失败，请手动选择路径。', 'warn'),
      );
    }
  });
  $('#logSearch')?.addEventListener('input', renderLogs);
  $('#logLevel')?.addEventListener('change', renderLogs);
  $('#logPause')?.addEventListener('change', () => {
    state.logPaused = $('#logPause').checked;
    if (!state.logPaused) {
      const list = $('#logList');
      list.scrollTop = list.scrollHeight;
    }
  });
  $('#btnClearOverviewHistory')?.addEventListener('click', () => clearHistory('all'));
  $('#btnClearDirectoryHistory')?.addEventListener('click', () => clearHistory('directory'));
  $('#btnClearInplaceHistory')?.addEventListener('click', () => clearHistory('inplace'));
  $('#btnClearLogs')?.addEventListener('click', () => {
    if (!window.confirm('清空当前显示的日志视图吗？\n\n磁盘上的 engine.log 不会被删除。')) return;
    state.logs = [];
    renderLogs();
    renderWatch();
    toast('显示日志已清空，磁盘日志仍保留。', 'info');
  });
  $('#btnExportLogs')?.addEventListener('click', exportLogs);
  $('#btnOpenLogFolder')?.addEventListener('click', () => api.shell.openLogFolder());

  $('#pageScroll')?.addEventListener('scroll', updateSettingsNavOnScroll, { passive: true });
  $('#settingsForm')?.addEventListener('input', markSettingsDirty);
  $('#settingsForm')?.addEventListener('change', markSettingsDirty);
  $('#settingsForm')?.addEventListener('submit', saveSettings);
  $('#btnSaveSettingsTop')?.addEventListener('click', () => {
    $('#settingsForm')?.requestSubmit();
  });
  $('#btnResetSettings')?.addEventListener('click', () => {
    fillSettings();
    toast('已恢复为当前运行配置。', 'info');
  });
  $$('.settings-nav-item').forEach((button) => {
    button.addEventListener('click', () => {
      $$('.settings-nav-item').forEach((item) => item.classList.toggle('active', item === button));
      const target = document.getElementById(button.dataset.settingsTarget);
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });
  $('#settingsOpenData')?.addEventListener('click', () => {
    if (state.info) api.shell.openPath(state.info.dataDir);
  });
  $('#settingsOpenData2')?.addEventListener('click', () => {
    if (state.info) api.shell.openPath(state.info.dataDir);
  });
  $('#settingsOpenServiceData')?.addEventListener('click', () => {
    if (state.info) api.shell.openPath(state.info.serviceDataDir);
  });
  $('#settingsChangeData')?.addEventListener('click', async () => {
    if (state.engineMode === 'service') {
      return toast('服务模式的数据目录由服务安装位置固定；本地模式才可更改。', 'warn', '当前为服务模式');
    }
    const target = await api.dialog.chooseFolder({ title: '选择本地数据目录' });
    if (!target) return;
    if (!window.confirm(`确定将本地数据目录切换为：\n${target}\n\n应用会迁移配置并重启。`)) return;
    try {
      const result = await api.app.setDataDir(target);
      if (result && result.restartRequired) {
        toast('数据目录已保存，正在重启应用…', 'info', '需要重启');
        await api.app.restart();
      } else {
        toast('数据目录未变化。', 'info');
      }
    } catch (error) {
      toast(error.message, 'error', '切换失败');
    }
  });
  $('#settingsOpenLogs')?.addEventListener('click', () => {
    if (state.info) api.shell.openPath(state.info.logsDir);
  });

  $('#btnOpenWatchSettings')?.addEventListener('click', () => navigate('watch'));
  $('#btnServiceInstall')?.addEventListener('click', () => serviceAction('install', '安装并启动服务'));
  $('#btnServiceStart')?.addEventListener('click', () => serviceAction('start', '启动服务'));
  $('#btnServiceStop')?.addEventListener('click', () => serviceAction('stop', '停止服务'));
  $('#btnServiceUninstall')?.addEventListener('click', () => serviceAction('uninstall', '卸载服务'));
  $('#btnServiceRefresh')?.addEventListener('click', refreshServiceStatus);
  $('#setFileWorkers')?.addEventListener('input', () => setText('#setFileWorkersValue', $('#setFileWorkers').value));
  $('#setArchiveWorkers')?.addEventListener('input', () => setText('#setArchiveWorkersValue', $('#setArchiveWorkers').value));
  $('#browse7z')?.addEventListener('click', async () => {
    const files = await api.dialog.chooseFiles({ title: '选择 7z.exe' });
    if (files && files[0]) {
      $('#set7z').value = files[0];
      markSettingsDirty();
    }
  });
  $('#browseRar')?.addEventListener('click', async () => {
    const files = await api.dialog.chooseFiles({ title: '选择 Rar.exe 或 WinRAR.exe' });
    if (files && files[0]) {
      $('#setRar').value = files[0];
      markSettingsDirty();
    }
  });
  $$('#themeSwitch .seg-btn').forEach((button) => {
    button.addEventListener('click', () => {
      applyTheme(button.dataset.themeValue);
      markSettingsDirty();
    });
  });
  $('#btnWebStart')?.addEventListener('click', () => saveWebSettings(true));
  $('#btnWebStop')?.addEventListener('click', stopWebService);
  $('#btnWebSave')?.addEventListener('click', () => saveWebSettings(false));
  $('#btnWebOpen')?.addEventListener('click', async () => {
    try { await api.web.open(); } catch (error) { toast(error.message, 'error', '打开失败'); }
  });
  $('#btnWebCopy')?.addEventListener('click', copyWebUrl);
  $('#btnGenerateToken')?.addEventListener('click', generateWebToken);
  $$('#webEnabled, #webBind, #webPort, #webToken, #webAllowPathJobs, #webMaxUpload').forEach((node) => {
    const markWebDirty = () => { state.webDirty = true; };
    node.addEventListener('input', markWebDirty);
    node.addEventListener('change', markWebDirty);
  });

  api.web.onStatus((info) => {
    state.web = info && info.running ? info : null;
    renderWeb();
    if (info && info.error) toast(info.error, 'error', 'Web 服务错误');
  });

  bindUpdateEvents();
  $('#btnAboutLogs')?.addEventListener('click', () => {
    if (state.info) api.shell.openPath(state.info.dataDir);
  });
  $('#btnRestartEngine')?.addEventListener('click', restartEngineFromUi);
  $('#menuRestartEngine')?.addEventListener('click', restartEngineFromUi);
  $('#menuOpenOutput')?.addEventListener('click', () => {
    const target = state.config && state.config.outputDir;
    if (target) api.shell.openPath(target);
    else toast('尚未配置输出目录', 'warn');
  });
  $('#menuOpenLogs')?.addEventListener('click', () => api.shell.openLogFolder());

  api.engine.onEvent(({ name, data }) => {
    if (name === 'ready' || name === 'state') {
      applyState(data, name === 'ready');
      if (name === 'ready') {
        state.engineReady = true;
        state.engineRunning = true;
        setStatus(true, 'C++ 引擎在线');
        loadLogs();
      }
    } else if (name === 'job') {
      if (data && data.watch) {
        state.watch = { running: !['stopped', 'error', 'cancelled'].includes(data.state), job: data };
      } else if (data) {
        state.activeJob = ['completed', 'completed_with_warnings', 'error', 'cancelled'].includes(data.state) ? null : data;
        if (['completed', 'completed_with_warnings', 'error', 'cancelled'].includes(data.state)) {
          setTimeout(refreshState, 350);
        }
      }
      renderAll();
    } else if (name === 'config' && data) {
      state.config = data;
      if (!state.settingsDirty) fillSettings();
      applyTheme(data.theme || state.selectedTheme, false);
      renderEngine();
    } else if (name === 'history' && data) {
      state.history = [data, ...state.history.filter((item) => item.id !== data.id)].slice(0, 30);
      renderHistory();
    } else if (name === 'log' && data) {
      appendLog(data);
      if (state.view === 'watch') renderWatch();
    } else if (name === 'shutdown') {
      setStatus(false, '引擎正在退出');
    }
  });

  api.engine.onStatus((status) => {
    if (status.mode) state.engineMode = status.mode;
    if (status.restarting) {
      toast(status.message || '引擎正在自动重启', 'warn', '进程守护');
    }
    setStatus(Boolean(status.running), status.running
      ? (state.engineMode === 'service' ? 'C++ 服务在线' : 'C++ 引擎在线')
      : '引擎已停止');
    if (!status.running && status.error) {
      toast(status.error, 'error', '引擎异常');
      hideBoot();
    }
    if (status.running) {
      setTimeout(() => {
        refreshState();
        loadLogs();
      }, 500);
    }
  });

  api.onToast((payload) => {
    if (payload && payload.message) toast(payload.message, payload.type || 'info');
  });

  api.onNavigateInplace((path) => {
    if (!path) return;
    navigate('inplace');
    $('#inplaceSource').value = path;
    localStorage.setItem('fu.inplaceSource', path);
    setTimeout(async () => {
      const stat = await api.fs.stat(path);
      if (!stat.isDirectory) {
        state.inplaceMode = 'copy';
        renderInplace();
      }
      toast('已从资源管理器载入路径，确认处理方式后开始。', 'info', '原地下载');
    }, 200);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      $('#dropOverlay')?.classList.remove('show');
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r') {
      event.preventDefault();
      refreshState();
    }
  });
}

function hideBoot() {
  const overlay = $('#bootOverlay');
  if (overlay) overlay.classList.add('hidden');
}

async function init() {
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  applyTheme(state.selectedTheme, false);
  bindEvents();
  setupDrop();
  navigate('overview');
  try {
    state.info = await api.app.info();
    state.engineMode = state.info.engineMode || 'local';
    setText('#aboutVersion', state.info.version || '1.0.24');
    setText('#settingsMenuVersion', `v${state.info.version || '1.0.24'}`);
    try {
      renderUpdate(await api.app.updateStatus());
    } catch {
      // 更新状态读取失败不影响主界面。
    }
    refreshServiceStatus();
    try {
      const webInfo = await api.web.info();
      state.web = webInfo && webInfo.running ? webInfo : null;
    } catch {
      state.web = state.info.web && state.info.web.running ? state.info.web : null;
    }
    if (state.info.pendingInplacePath) {
      const pending = state.info.pendingInplacePath;
      $('#inplaceSource').value = pending;
      localStorage.setItem('fu.inplaceSource', pending);
      setTimeout(() => navigate('inplace'), 300);
    }
  } catch {
    // ignore
  }
  const data = await refreshState();
  if (data) {
    hideBoot();
    await loadLogs();
    const config = state.config || {};
    if (config.theme) applyTheme(config.theme, false);
    if (config.autoStartWatch && state.watch && state.watch.running) {
      setTimeout(() => toast('文件监控已在后台运行。', 'info', 'FileUpdate'), 800);
    }
  } else {
    setTimeout(async () => {
      const retry = await refreshState();
      if (retry) {
        hideBoot();
        await loadLogs();
      }
    }, 1800);
  }
  setTimeout(hideBoot, 6000);
  setInterval(() => {
    if (state.web && state.web.running && state.view === 'web') renderWeb();
  }, 30000);
}

document.addEventListener('DOMContentLoaded', init);
