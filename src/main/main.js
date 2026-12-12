'use strict';

// ============================================================================
// Electron 主进程
//
// 三种运行形态：
//   1. 正常桌面：创建窗口/托盘，启动或连接引擎
//   2. --hidden / --inplace：右键任务，隐藏窗口并显示右下角进度框
//   3. --web-only：由 Windows 服务启动，不创建窗口，只托管 WebServer
//
// 安全边界：
//   renderer 开启 contextIsolation/sandbox，只通过 preload 暴露白名单 API；
//   文件系统、引擎、Web 服务都在主进程或 C++ 引擎中完成。
// ============================================================================
const { app, BrowserWindow, dialog, ipcMain, shell, Tray, Menu, nativeImage, Notification, screen } = require('electron');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFile } = require('child_process');
const { EngineClient } = require('./engine-client');
const { WebServer } = require('./web-server');
const { ServiceManager } = require('./service-manager');
const { UpdateManager, UPDATE_PAGE } = require('./updater');

const ROOT = path.resolve(__dirname, '..', '..');
const isDev = !app.isPackaged;

// 数据目录的“引导文件”必须放在固定位置，否则软件重启后找不到用户自定义目录。
// 默认是本机用户 AppData；data-location.txt 只记录实际数据目录。
const PORTABLE_DIR = process.env.PORTABLE_EXECUTABLE_DIR || '';
const PORTABLE_MODE = Boolean(PORTABLE_DIR);
if (PORTABLE_MODE) {
  // 独立应用标识/单实例锁，允许便携版与安装版同时运行。
  app.setName('FileUpdate Portable');
  app.setAppUserModelId('com.fileupdate.desktop.portable');
}
let BOOTSTRAP_DIR = app.getPath('userData');
if (PORTABLE_MODE) {
  const portableData = path.join(PORTABLE_DIR, 'FileUpdate-Data');
  try {
    fs.mkdirSync(portableData, { recursive: true });
    app.setPath('userData', portableData);
    BOOTSTRAP_DIR = portableData;
  } catch {
    // 便携版目录只读时回退到用户 AppData，但引擎仍使用本地模式。
  }
} else if (app.isPackaged) {
  // 安装版的所有运行数据与程序放在同一个安装根目录下，卸载时可整目录清理。
  // 但 Electron 的 userData（窗口状态、GPU/HTTP 缓存等）必须留在当前用户
  // AppData：1.0.23 起服务数据目录收紧为 SYSTEM/Administrators 专属，普通
  // 用户无法再写入安装根目录。
  const installData = path.join(path.dirname(process.resourcesPath), 'data');
  try {
    fs.mkdirSync(installData, { recursive: true });
  } catch {
    // 目录已由安装器创建；创建失败时仍保留安装根 data 作为服务数据目录。
  }
  BOOTSTRAP_DIR = installData;
}
const PORTABLE_SERVICE_MARKER = path.join(BOOTSTRAP_DIR, 'portable-service.txt');
const PORTABLE_LOCK_FILE = path.join(BOOTSTRAP_DIR, 'portable-instance.lock');
const PORTABLE_QUEUE_DIR = path.join(BOOTSTRAP_DIR, 'portable-invocations');
let portableQueueTimer = null;
function portableUsesService() {
  return PORTABLE_MODE && fs.existsSync(PORTABLE_SERVICE_MARKER);
}

function acquirePortableInstanceLock() {
  if (!PORTABLE_MODE) return true;
  try {
    fs.mkdirSync(PORTABLE_QUEUE_DIR, { recursive: true });
  } catch { /* ignore */ }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(PORTABLE_LOCK_FILE, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') return true;
      let pid = 0;
      try { pid = Number(fs.readFileSync(PORTABLE_LOCK_FILE, 'utf8')); } catch { /* ignore */ }
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          return false;
        } catch (killError) {
          if (killError.code !== 'ESRCH') return false;
        }
      }
      try { fs.unlinkSync(PORTABLE_LOCK_FILE); } catch { /* ignore */ }
    }
  }
  return false;
}

function queuePortableInvocation(argv) {
  try {
    fs.mkdirSync(PORTABLE_QUEUE_DIR, { recursive: true });
    const id = `${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}`;
    fs.writeFileSync(path.join(PORTABLE_QUEUE_DIR, `${id}.json`), JSON.stringify({ argv }), 'utf8');
  } catch { /* ignore */ }
}

function releasePortableInstanceLock() {
  if (!PORTABLE_MODE) return;
  try {
    if (Number(fs.readFileSync(PORTABLE_LOCK_FILE, 'utf8')) === process.pid) {
      fs.unlinkSync(PORTABLE_LOCK_FILE);
    }
  } catch { /* ignore */ }
}

function startPortableQueueWatcher() {
  if (!PORTABLE_MODE || portableQueueTimer) return;
  portableQueueTimer = setInterval(() => {
    if (!app.isReady()) return;
    let entries = [];
    try { entries = fs.readdirSync(PORTABLE_QUEUE_DIR).filter((name) => name.endsWith('.json')).sort(); } catch { return; }
    for (const name of entries) {
      const file = path.join(PORTABLE_QUEUE_DIR, name);
      let payload = null;
      try { payload = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* ignore */ }
      try { fs.unlinkSync(file); } catch { /* ignore */ }
      if (!payload || !Array.isArray(payload.argv)) continue;
      const incoming = quickPathsFromArgv(payload.argv);
      if (incoming.length) enqueueQuickTasks(incoming);
      else showWindow();
    }
  }, 400);
}
const DATA_LOCATION_FILE = path.join(BOOTSTRAP_DIR, 'data-location.txt');
function resolveServiceDataDir() {
  // 安装版与服务共用安装根目录下的 data，不再读取 ProgramData 指针。
  if (app.isPackaged && !PORTABLE_MODE) {
    return path.join(path.dirname(process.resourcesPath), 'data');
  }
  return BOOTSTRAP_DIR;
}
const SERVICE_DATA_DIR = resolveServiceDataDir();
function resolveDataDir() {
  try {
    if (!fs.existsSync(DATA_LOCATION_FILE)) return BOOTSTRAP_DIR;
    const raw = fs.readFileSync(DATA_LOCATION_FILE, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw || !path.isAbsolute(raw)) return BOOTSTRAP_DIR;
    fs.mkdirSync(raw, { recursive: true });
    return path.normalize(raw);
  } catch {
    return BOOTSTRAP_DIR;
  }
}
let DATA_DIR = resolveDataDir();

function writeUpdateLog(payload) {
  try {
    // 1.0.23：服务数据目录的其余部分已收紧为 SYSTEM/Administrators 专属，
    // 只有 data\updates 对交互用户可写；更新日志改写到该目录以保留普通用户
    // 的更新诊断能力。
    const updatesDir = path.join(DATA_DIR, 'updates');
    fs.mkdirSync(updatesDir, { recursive: true });
    fs.appendFileSync(path.join(updatesDir, 'update.log'),
      JSON.stringify({ at: new Date().toISOString(), ...payload }) + '\n', 'utf8');
  } catch { /* ignore */ }
}

const INSTALL_ROOT = app.isPackaged ? path.dirname(process.resourcesPath) : ROOT;
const updateManager = new UpdateManager({
  app,
  dataDir: DATA_DIR,
  installRoot: INSTALL_ROOT,
  portable: PORTABLE_MODE,
  // 生产只接受 HTTPS；开发或本机自动测试可显式放开回环 HTTP。
  allowInsecureHttp: !app.isPackaged || process.env.FU_UPDATE_ALLOW_INSECURE === '1',
  log: writeUpdateLog,
});
updateManager.onStatus((status) => sendToRenderer('update:status', status));

async function checkForUpdates() {
  return updateManager.check();
}

function updateDialogParent() {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
}

function formatUpdateSize(bytes) {
  const value = Number(bytes) || 0;
  if (value <= 0) return '未知大小';
  if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

async function openUpdateLog(status) {
  const target = status && status.logPath;
  if (target && fs.existsSync(target)) {
    await shell.openPath(target);
    return;
  }
  if (status && status.installerPath) {
    shell.showItemInFolder(status.installerPath);
    return;
  }
  shell.openPath(updateManager.updatesDir);
}

async function showPortableInstructions(status) {
  const isFolder = status.kind === 'portableFolder';
  const stagedDir = status.stagedDir || '';
  const answer = await dialog.showMessageBox(updateDialogParent(), {
    type: 'info',
    title: '便携版更新已下载',
    message: `FileUpdate ${status.latest} 更新包已下载并验证`,
    detail: isFolder
      ? `暂存目录：${stagedDir || '（未生成）'}\n`
        + `程序目录：${status.installRoot || ''}\n\n`
        + '文件夹便携版不会在程序运行时自动替换自身。安全步骤：\n'
        + '1. 完全退出 FileUpdate（托盘图标也要退出）；\n'
        + '2. 备份当前程序目录；\n'
        + '3. 把暂存目录中的全部内容复制到程序目录并覆盖旧程序文件；\n'
        + '4. 保留程序目录中已有的 FileUpdate-Data 数据目录，不要删除或覆盖；\n'
        + '5. 启动 FileUpdatePortable.exe 完成更新。\n\n'
        + '暂存包已通过 ZIP SHA-256 与包内 FileUpdate.exe 代码签名校验，'
        + '但复制替换由你手动完成，客户端不会自动替换正在运行的程序。'
      : `更新包：${status.installerPath}\n\n`
        + '便携单文件版不会在程序运行时自动替换自身。请先退出 FileUpdate，'
        + '备份当前的 FileUpdate.exe，再用新下载的 exe 替换它；同目录的 FileUpdate-Data 必须保留。'
        + '替换完成后再启动 FileUpdate。',
    buttons: isFolder && stagedDir ? ['打开暂存目录', '确定'] : ['打开更新包位置', '确定'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  if (answer.response === 0) {
    if (isFolder && stagedDir) await shell.openPath(stagedDir);
    else shell.showItemInFolder(status.installerPath);
  }
  return status;
}

async function startUpdateDownload({ installAfter = false } = {}) {
  if (quitting) return { ok: false, error: '应用正在退出' };
  const before = updateManager.getStatus();
  if (!before.hasUpdate) return { ok: false, error: '没有可用更新' };
  const result = await updateManager.download();
  if (!result.ok) {
    if (!result.cancelled && !quitting) {
      await dialog.showMessageBox(updateDialogParent(), {
        type: 'error',
        title: '更新下载失败',
        message: '无法下载更新包',
        detail: result.error || '未知错误',
        buttons: ['确定'],
        noLink: true,
      });
    }
    return result;
  }
  sendToRenderer('update:status', updateManager.getStatus());
  if (installAfter && result.canAutoInstall) {
    return confirmAndStartInstall();
  }
  if (installAfter && !result.canAutoInstall) {
    return showPortableInstructions(result);
  }
  if (!quitting) {
    await dialog.showMessageBox(updateDialogParent(), {
      type: 'info',
      title: '更新包已准备好',
      message: `FileUpdate ${result.latest} 更新包已下载并通过校验`,
      detail: result.canAutoInstall
        ? '可随时在“设置 → 关于 FileUpdate”中点击“安装并重启”完成更新。'
        : (result.kind === 'portableFolder'
          ? `已解压到暂存目录：${result.stagedDir || updateManager.updatesDir}\n`
            + '文件夹便携版不会自动替换正在运行的程序；请到“设置 → 关于 FileUpdate”查看安全替换步骤。'
          : '便携版不会自动替换正在运行的程序，请到“设置 → 关于 FileUpdate”查看替换说明。'),
      buttons: ['确定'],
      noLink: true,
    });
  }
  return result;
}

async function confirmAndStartInstall() {
  if (quitting) return { ok: false, error: '应用正在退出' };
  const status = updateManager.getStatus();
  if (!status.verified || !status.canAutoInstall) {
    return { ok: false, error: '更新包尚未下载并验证' };
  }
  const signature = status.verification || {};
  const notes = status.notes ? `\n\n更新内容：\n${String(status.notes).slice(0, 900)}` : '';
  const answer = await dialog.showMessageBox(updateDialogParent(), {
    type: 'warning',
    title: '安装更新',
    message: `安装 FileUpdate ${status.latest} 并重启应用？`,
    detail: `当前版本：${status.current}\n最新版本：${status.latest}\n安装类型：${status.kindLabel}\n`
      + `安装包：${formatUpdateSize(status.asset && status.asset.size)}\n`
      + `SHA-256：${(signature.sha256 || '').slice(0, 16)}…（已校验）\n`
      + `代码签名：${signature.trusted ? '已验证（证书受本机信任）' : '已验证（固定指纹，证书链未受信任）'}\n\n`
      + '安装会退出应用并停止本地引擎/服务，正在运行的任务会被中断。'
      + '安装失败时更新包会保留，可在“设置 → 关于 FileUpdate”重试。'
      + '本版本不提供自动回滚到旧版本。'
      + notes,
    buttons: ['立即安装并重启', '取消'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  if (answer.response !== 0) return { ok: false, cancelled: true, error: '已取消安装' };
  return triggerUpdateInstall();
}

function scheduleQuitForUpdate() {
  sendToRenderer('update:status', updateManager.getStatus());
  setTimeout(() => {
    quitting = true;
    app.quit();
  }, 900);
}

async function triggerUpdateInstall() {
  if (quitting) return { ok: false, error: '应用正在退出' };
  const result = await updateManager.install();
  if (!result.ok) {
    if (!quitting) {
      await dialog.showMessageBox(updateDialogParent(), {
        type: result.cancelled ? 'info' : 'error',
        title: result.cancelled ? '已取消安装' : '安装未启动',
        message: result.cancelled ? '已取消管理员授权' : '无法启动更新安装',
        detail: result.error || '请打开更新日志查看详情。',
        buttons: ['确定'],
        noLink: true,
      });
    }
    return result;
  }
  scheduleQuitForUpdate();
  return result;
}

async function promptForUpdate(result) {
  if (!result || !result.hasUpdate || quitting) return;
  const notes = result.notes ? `\n\n更新内容：\n${String(result.notes).slice(0, 1200)}` : '';
  writeUpdateLog({ event: 'prompt-open', latest: result.latest, current: result.current, kind: result.kind });

  if (!result.canDownload) {
    const answer = await dialog.showMessageBox(updateDialogParent(), {
      type: 'info',
      title: '发现新版本',
      message: `FileUpdate ${result.latest} 已发布`,
      detail: `当前版本：${result.current}\n最新版本：${result.latest}\n安装类型：${result.kindLabel}\n\n`
        + `${result.thumbprintError || result.assetError || '当前安装类型没有可自动安装的更新包。'}`
        + `${notes}\n\n请打开下载页面手动下载对应安装包。`,
      buttons: ['打开下载页面', '稍后'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (answer.response === 0) await shell.openExternal(result.pageUrl || UPDATE_PAGE);
    return;
  }

  const portable = result.kind === 'portable' || result.kind === 'portableFolder';
  const buttons = portable
    ? ['下载更新', '打开下载页面', '稍后']
    : ['下载并安装', '仅下载', '稍后'];
  const detail = [
    `当前版本：${result.current}`,
    `最新版本：${result.latest}`,
    `安装类型：${result.kindLabel}`,
    result.asset ? `更新包：${formatUpdateSize(result.asset.size)}` : '',
    '',
    '更新包会先校验 SHA-256 与 Authenticode 代码签名。',
    portable
      ? (result.kind === 'portableFolder'
        ? '文件夹便携版会校验 ZIP SHA-256 与包内 FileUpdate.exe 签名，解压到暂存目录后由你手动替换；不会自动替换运行中的程序。'
        : '便携版不会自动替换正在运行的程序，下载后请按提示手动替换。')
      : '安装会退出应用并停止本地引擎/服务，正在运行的任务会被中断。',
    notes,
  ].filter(Boolean).join('\n');
  const answer = await dialog.showMessageBox(updateDialogParent(), {
    type: 'info',
    title: '发现新版本',
    message: `FileUpdate ${result.latest} 已发布`,
    detail,
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1,
    noLink: true,
  });
  writeUpdateLog({ event: 'prompt', latest: result.latest, response: answer.response });
  if (answer.response === 0) {
    // 安装版：下载后进入安装确认；便携版：下载后显示人工替换说明。
    await startUpdateDownload({ installAfter: true });
  } else if (answer.response === 1) {
    if (portable) await shell.openExternal(result.pageUrl || UPDATE_PAGE);
    else await startUpdateDownload({ installAfter: false });
  }
}

function scheduleUpdateCheck() {
  if (WEB_ONLY || process.argv.includes('--hidden') || process.argv.includes('--inplace')) return;
  setTimeout(() => {
    if (quitting) return;
    checkForUpdates().then((result) => {
      writeUpdateLog({ event: 'startup-check', ok: result.ok, latest: result.latest, hasUpdate: result.hasUpdate });
      if (result.ok && result.hasUpdate) promptForUpdate(result).catch(() => {});
    }).catch((error) => writeUpdateLog({ event: 'startup-check-error', error: String(error.message || error) }));
  }, 5000);
}

function scheduleUpdateResultNotice() {
  setTimeout(async () => {
    if (quitting) return;
    try {
      const stale = updateManager.takeStalePending();
      if (stale) {
        const answer = await dialog.showMessageBox(updateDialogParent(), {
          type: 'warning',
          title: '上次更新未完成',
          message: '没有找到上次更新的完成记录',
          detail: `应用在 ${stale.startedAt || '上次更新时'} 退出后，更新助手没有写入结果。\n`
            + `日志：${stale.logPath || ''}\n\n`
            + '当前安装可能仍是旧版本，也可能已经部分更新。请先确认版本号；'
            + '如需重试，请到“设置 → 关于 FileUpdate”重新检查更新。',
          buttons: ['打开更新目录', '确定'],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        });
        if (answer.response === 0) shell.openPath(updateManager.updatesDir);
      }

      const result = updateManager.consumeResult();
      if (!result || quitting) return;
      sendToRenderer('update:status', updateManager.getStatus());
      const serviceText = result.serviceRunning === null
        ? '未检查'
        : result.serviceRunning ? '运行中' : '未运行';
      const webText = result.webHealthy === null
        ? '未检查'
        : result.webHealthy ? '正常' : '异常';
      if (result.ok) {
        const answer = await dialog.showMessageBox(updateDialogParent(), {
          type: 'info',
          title: '更新完成',
          message: `FileUpdate 已更新到 v${result.installedVersion || result.targetVersion}`,
          detail: `原版本：${result.fromVersion || '未知'}\n安装类型：${result.kind}\n`
            + `服务状态：${serviceText}\nWeb 健康检查：${webText}\n`
            + (result.exitCode === 3010 || result.exitCode === 1641 ? '安装程序要求重启系统以完成更新。\n' : '')
            + '\n更新日志已保留在数据目录的 updates 文件夹。',
          buttons: ['确定', '打开更新日志'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (answer.response === 1) await openUpdateLog(result);
      } else {
        const answer = await dialog.showMessageBox(updateDialogParent(), {
          type: 'error',
          title: '更新未完成',
          message: result.installed
            ? '更新文件已写入，但健康检查未通过'
            : '更新没有完成',
          detail: `目标版本：${result.targetVersion}\n安装类型：${result.kind}\n`
            + `安装程序退出码：${result.exitCode}\n服务状态：${serviceText}\n`
            + `${result.message ? `\n${result.message}\n` : ''}`
            + `\n更新包已保留：${result.installerPath || '无'}\n`
            + '未实现自动回滚到旧版本。可先重试安装；如仍失败，请保留日志并手动重新安装旧版本。',
          buttons: ['打开更新包目录', '打开更新日志', '关闭'],
          defaultId: 0,
          cancelId: 2,
          noLink: true,
        });
        if (answer.response === 0) shell.openPath(updateManager.updatesDir);
        if (answer.response === 1) await openUpdateLog(result);
      }
    } catch (error) {
      writeUpdateLog({ event: 'result-notice-error', error: String(error.message || error) });
    }
  }, 2600);
}

const WEB_ONLY = process.argv.includes('--web-only');
// Web-only 进程由 Windows 服务启动，不能抢占桌面端的单实例锁。
let gotLock = true;
if (!WEB_ONLY) {
  if (PORTABLE_MODE) {
    gotLock = acquirePortableInstanceLock();
    if (!gotLock) queuePortableInvocation(process.argv);
  } else {
    gotLock = app.requestSingleInstanceLock();
  }
}

if (!gotLock) {
  if (PORTABLE_MODE) app.exit(0);
  else app.quit();
} else if (WEB_ONLY) {
  bootWebOnly();
} else {
  boot();
}

let mainWindow = null;
let tray = null;
let engine = null;
let quitting = false;
let engineStopped = false;
let engineStartPromise = null;
let pendingInplacePath = null;
let pendingInplacePaths = [];
let quickQueue = [];
let closeToTray = true;
let configCache = null;
let trayWatchRunning = false;
let saveBoundsTimer = null;
let webServer = null;
let webInfo = null;
let webStarting = false;
let progressWindow = null;
let progressTimer = null;
let progressTimeoutTimer = null;
const QUICK_PROGRESS_TIMEOUT_MS = 30 * 60 * 1000;
let quickTask = null;
let quickProgress = null;
let quickPollTimer = null;
let quickStarting = false;
let quickBatchTotal = 0;
let quickBatchCompleted = 0;
let quickBatchFailed = 0;
let quickBatchWarnings = 0;
let quickAdvanceTimer = null;
let serviceManager = null;

function registerPortableContextMenu() {
  if (!PORTABLE_MODE) return;
  const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
  const command = `"${exe}" --inplace "%1"`;
  for (const scope of ['*', 'Directory']) {
    const base = `HKCU\\Software\\Classes\\${scope}\\shell\\FileUpdatePortable`;
    execFile('reg.exe', ['add', base, '/ve', '/d', 'FileUpdate Portable', '/f'], () => {});
    execFile('reg.exe', ['add', base, '/v', 'Icon', '/d', `${exe},0`, '/f'], () => {});
    execFile('reg.exe', ['add', `${base}\\command`, '/ve', '/d', command, '/f'], () => {});
  }
}

function boot() {
  app.setAppUserModelId(PORTABLE_MODE ? 'com.fileupdate.desktop.portable' : 'com.fileupdate.desktop');
  app.on('second-instance', (_event, argv) => {
    const incoming = quickPathsFromArgv(argv);
    if (incoming.length) {
      enqueueQuickTasks(incoming);
    } else {
      showWindow();
    }
  });

  app.whenReady().then(async () => {
    pendingInplacePaths = process.argv.includes('--inplace') ? quickPathsFromArgv(process.argv) : [];
    pendingInplacePath = pendingInplacePaths[0] || null;
    serviceManager = new ServiceManager({ app, root: ROOT });
    const hidden = process.argv.includes('--hidden') || pendingInplacePaths.length > 0;
    createWindow(hidden);
    createTray();
    bindIpc();
    startPortableQueueWatcher();
    registerPortableContextMenu();
    await ensureInstalledContextMenu();
    await startEngine();
    if (PORTABLE_MODE) {
      // 便携版首次运行在后台补齐当前用户证书，不阻塞窗口和引擎启动。
      ensureUserCertificateTrust().catch(() => {});
    }
    if (pendingInplacePaths.length) {
      const initialPaths = pendingInplacePaths;
      pendingInplacePaths = [];
      pendingInplacePath = null;
      setTimeout(() => enqueueQuickTasks(initialPaths), 250);
    }
    if (!hidden) scheduleUpdateCheck();
    if (!hidden) scheduleUpdateResultNotice();
    app.on('activate', () => showWindow());
  });

  app.on('before-quit', (event) => {
    if (engineStopped) return;
    event.preventDefault();
    quitting = true;
    shutdownEngine().finally(() => {
      engineStopped = true;
      app.quit();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      // 托盘常驻时不退出。
      if (!tray) app.quit();
    }
  });

  app.on('will-quit', () => {
    if (tray) {
      tray.destroy();
      tray = null;
    }
    if (portableQueueTimer) {
      clearInterval(portableQueueTimer);
      portableQueueTimer = null;
    }
    releasePortableInstanceLock();
  });
}

function bindQuitHandlers() {
  app.on('before-quit', (event) => {
    if (engineStopped) return;
    event.preventDefault();
    quitting = true;
    shutdownEngine().finally(() => {
      engineStopped = true;
      app.quit();
    });
  });
}

function bootWebOnly() {
  app.setAppUserModelId('com.fileupdate.desktop.web');
  // Web-only 进程由 SYSTEM 服务启动，不能使用 SYSTEM 的 AppData 作为上传目录；
  // 统一使用服务数据目录，避免 web-uploads 落到受保护的系统目录。
  DATA_DIR = resolveServiceDataDir();
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    app.setPath('userData', DATA_DIR);
  } catch {
    // 保持默认目录，后续 WebServer 会给出明确错误。
  }
  app.whenReady().then(async () => {
    serviceManager = new ServiceManager({ app, root: ROOT });
    await startEngine();
  });
  bindQuitHandlers();
}

function quickPathsFromArgv(argv) {
  // Electron/Chromium reorders argv when an app is started from a second
  // instance. Collect every non-switch path, not only the last one, so a
  // multi-file Explorer selection can be queued and processed one by one.
  const appRoot = path.resolve(ROOT).toLowerCase();
  const appPath = path.resolve(app.getAppPath()).toLowerCase();
  const candidates = [];
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value || value.startsWith('--')) continue;
    const normalized = path.resolve(value).toLowerCase();
    if (normalized === appRoot || normalized === appPath) continue;
    if (normalized === path.resolve(process.execPath).toLowerCase()) continue;
    if (/\.asar$/i.test(normalized)) continue;
    if (!candidates.some((item) => path.resolve(item).toLowerCase() === normalized)) {
      try {
        if (fs.existsSync(value)) candidates.push(value);
      } catch {
        // ignore
      }
    }
  }
  return candidates;
}

function quickPathFromArgv(argv) {
  return quickPathsFromArgv(argv)[0] || '';
}

function processQuickQueue() {
  if (quickTask || quickStarting || quickQueue.length === 0 || quitting) return;
  if (!engine || !engine.running) {
    setTimeout(processQuickQueue, 400);
    return;
  }
  const next = quickQueue.shift();
  quickStarting = true;
  runQuickTask(next).catch((error) => {
    showProgressError(String(error.message || error));
  }).finally(() => {
    quickStarting = false;
    if (!quickTask && quickQueue.length > 0) {
      setTimeout(processQuickQueue, 400);
    }
  });
}

function enqueueQuickTasks(paths) {
  const startingFresh = !quickTask && !quickStarting && quickQueue.length === 0;
  if (startingFresh) {
    quickBatchTotal = 0;
    quickBatchCompleted = 0;
    quickBatchFailed = 0;
    quickBatchWarnings = 0;
  }
  let added = 0;
  for (const value of paths || []) {
    if (!value) continue;
    if (quickTask && path.resolve(quickTask.path).toLowerCase() === path.resolve(value).toLowerCase()) {
      continue;
    }
    if (quickQueue.some((item) => path.resolve(item).toLowerCase() === path.resolve(value).toLowerCase())) {
      continue;
    }
    quickQueue.push(value);
    quickBatchTotal += 1;
    added += 1;
  }
  if (added > 0) processQuickQueue();
}

function windowStatePath() {
  return path.join(app.getPath('userData'), 'window.json');
}

function loadWindowState() {
  try {
    const value = JSON.parse(fs.readFileSync(windowStatePath(), 'utf8'));
    if (typeof value.width === 'number' && typeof value.height === 'number') return value;
  } catch {
    // ignore
  }
  return { width: 1280, height: 840 };
}

function ensureVisibleBounds(bounds) {
  const displays = screen.getAllDisplays();
  const visible = displays.some((display) => {
    const area = display.workArea;
    return bounds.x + 100 < area.x + area.width && bounds.x + bounds.width > area.x + 100 &&
      bounds.y + 60 < area.y + area.height && bounds.y + bounds.height > area.y + 60;
  });
  if (!visible) {
    delete bounds.x;
    delete bounds.y;
  }
  return bounds;
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const bounds = mainWindow.getBounds();
  fs.writeFileSync(windowStatePath(), JSON.stringify(bounds, null, 2), 'utf8');
}

function createWindow(hidden) {
  const bounds = ensureVisibleBounds(loadWindowState());
  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    frame: false,
    title: 'FileUpdate',
    icon: path.join(ROOT, 'src', 'renderer', 'assets', 'logo.ico'),
    backgroundColor: '#080d18',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // 隐藏到托盘/最小化后 Chromium 会节流渲染进程，导致恢复时窗口冻结。
      backgroundThrottling: false,
    },
  });

  mainWindow.loadFile(path.join(ROOT, 'src', 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => {
    if (!hidden) mainWindow.show();
  });
  mainWindow.on('close', (event) => {
    if (quitting) return;
    if (closeToTray && tray) {
      event.preventDefault();
      mainWindow.hide();
    } else {
      quitting = true;
      app.quit();
    }
  });
  mainWindow.on('closed', () => {
    // 避免后续 IPC/托盘/进度框继续引用已销毁窗口。
    mainWindow = null;
  });
  mainWindow.on('resize', debounceSaveBounds);
  mainWindow.on('move', debounceSaveBounds);
  mainWindow.on('maximize', () => sendToRenderer('window:maximized', true));
  mainWindow.on('unmaximize', () => sendToRenderer('window:maximized', false));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  if (isDev && process.argv.includes('--devtools')) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }
}

function debounceSaveBounds() {
  clearTimeout(saveBoundsTimer);
  saveBoundsTimer = setTimeout(saveWindowState, 400);
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function showWindow() {
  if (quitting) return;
  // 进度框/托盘里可能还保留着已经销毁的窗口引用，直接调用会抛
  // "Object has been destroyed"。这里重建一个主窗口。
  if (mainWindow && mainWindow.isDestroyed()) {
    mainWindow = null;
  }
  if (!mainWindow) {
    createWindow(false);
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createProgressWindow() {
  if (progressWindow && !progressWindow.isDestroyed()) return progressWindow;
  progressWindow = new BrowserWindow({
    width: 372,
    height: 132,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'progress', 'progress-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  progressWindow.setAlwaysOnTop(true, 'screen-saver');
  progressWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  progressWindow.loadFile(path.join(ROOT, 'src', 'progress', 'index.html'));
  progressWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  progressWindow.webContents.on('did-finish-load', () => {
    if (quickProgress) progressWindow.webContents.send('progress:update', quickProgress);
  });
  progressWindow.on('closed', () => {
    progressWindow = null;
  });
  return progressWindow;
}

function positionProgressWindow() {
  if (!progressWindow || progressWindow.isDestroyed()) return;
  const area = screen.getPrimaryDisplay().workArea;
  progressWindow.setPosition(area.x + area.width - 372 - 16, area.y + area.height - 132 - 16, false);
}

function armProgressTimeout() {
  if (progressTimeoutTimer || !quickTask) return;
  progressTimeoutTimer = setTimeout(async () => {
    progressTimeoutTimer = null;
    if (!quickTask) return;
    try {
      if (quickTask.jobId && engine && engine.running) {
        await engine.rpc('cancel_job', { jobId: quickTask.jobId }, 10000);
      }
    } catch {
      // 超时后即使取消失败，也要让用户能关闭窗口。
    }
    showProgress({
      ...(quickProgress || {}),
      state: 'error',
      statusText: '任务超时，已停止等待，可关闭窗口',
      percent: 0,
      scanning: false,
    });
    scheduleProgressClose(8000);
  }, QUICK_PROGRESS_TIMEOUT_MS);
}

function showProgress(payload) {
  quickProgress = payload;
  if (payload && payload.state === 'running') armProgressTimeout();
  const win = createProgressWindow();
  positionProgressWindow();
  if (!win.isVisible()) win.showInactive();
  if (win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', () => {
      if (quickProgress) win.webContents.send('progress:update', quickProgress);
    });
  } else {
    win.webContents.send('progress:update', payload);
  }
}

function showProgressError(message) {
  showProgress({
    state: 'error',
    statusText: '任务未完成',
    path: message,
    percent: 0,
    completed: 0,
    total: 0,
    speed: 0,
    scanning: false,
  });
  scheduleProgressClose(9000);
}

function scheduleProgressClose(delay) {
  clearTimeout(progressTimer);
  progressTimer = setTimeout(() => closeProgressWindow(), delay);
}

function stopQuickPoll() {
  if (quickPollTimer) {
    clearInterval(quickPollTimer);
    quickPollTimer = null;
  }
}

function startQuickPoll() {
  stopQuickPoll();
  quickPollTimer = setInterval(async () => {
    if (!quickTask || !quickTask.jobId || !engine || !engine.running) return;
    try {
      const state = await engine.rpc('get_state', {}, 5000);
      const active = state.activeJob;
      const history = (state.history || []).find((item) => item.id === quickTask.jobId);
      if (active && active.id === quickTask.jobId) {
        handleQuickJob(active);
      } else if (history) {
        handleQuickJob(history);
      }
    } catch {
      // 轮询失败不改变进度窗口，继续等待下一次。
    }
  }, 800);
}

function closeProgressWindow() {
  clearTimeout(progressTimer);
  progressTimer = null;
  clearTimeout(progressTimeoutTimer);
  progressTimeoutTimer = null;
  clearTimeout(quickAdvanceTimer);
  quickAdvanceTimer = null;
  stopQuickPoll();
  if (progressWindow && !progressWindow.isDestroyed()) {
    progressWindow.destroy();
  }
  progressWindow = null;
  quickTask = null;
  quickProgress = null;
  if (quickQueue.length > 0) {
    setTimeout(processQuickQueue, 200);
  } else {
    quickBatchTotal = 0;
    quickBatchCompleted = 0;
    quickBatchFailed = 0;
    quickBatchWarnings = 0;
  }
}

function handleQuickJob(job) {
  if (!job || !quickTask || !quickTask.jobId || job.id !== quickTask.jobId) return;
  const percent = Math.max(0, Math.min(100, Number(job.percent) || 0));
  const terminal = ['completed', 'completed_with_warnings', 'error', 'cancelled'].includes(job.state);
  if (terminal && quickTask.terminalHandled) return;

  if (terminal) {
    quickTask.terminalHandled = true;
    clearTimeout(progressTimeoutTimer);
    progressTimeoutTimer = null;
    quickBatchCompleted += 1;
    if (job.state === 'error' || job.state === 'cancelled') quickBatchFailed += 1;
    quickBatchWarnings += Number(job.warningCount) || 0;
  }

  const total = Math.max(1, quickBatchTotal);
  const done = quickBatchCompleted;
  const currentIndex = Math.min(total, done + (terminal ? 0 : 1));
  let state = 'running';
  let statusText = `正在处理第 ${currentIndex}/${total} 个 · ${job.stage || '处理中'}`;

  if (terminal) {
    if (job.state === 'completed' || job.state === 'completed_with_warnings') {
      state = 'completed';
      if (done < total) {
        statusText = `已完成第 ${done}/${total} 个，准备下一个…`;
      } else if (quickBatchFailed > 0) {
        statusText = `全部完成，${quickBatchFailed} 个失败`;
      } else if (quickBatchWarnings > 0) {
        statusText = `全部完成，跳过 ${quickBatchWarnings} 个损坏文件`;
      } else {
        statusText = `全部完成，共 ${total} 个文件`;
      }
    } else if (job.state === 'error') {
      state = 'error';
      statusText = job.message || '处理失败';
    } else {
      state = 'error';
      statusText = '任务已取消';
    }
  }

  const overallPercent = terminal
    ? Math.min(100, (done / total) * 100)
    : Math.min(100, ((done + percent / 100) / total) * 100);

  showProgress({
    state,
    statusText,
    path: job.current || job.source || quickTask.path,
    percent: overallPercent,
    completed: done,
    total,
    speed: job.speed || 0,
    scanning: state === 'running' && percent <= 0,
  });

  if (terminal) {
    stopQuickPoll();
    if (quickQueue.length > 0) {
      clearTimeout(quickAdvanceTimer);
      quickAdvanceTimer = setTimeout(() => {
        quickTask = null;
        processQuickQueue();
      }, 700);
    } else {
      scheduleProgressClose(state === 'completed' ? 5500 : 9000);
    }
  }
}

async function runQuickTask(target) {
  if (!target) return;
  if (!engine || !engine.running) {
    showProgressError('C++ 引擎尚未就绪，请稍后重试');
    return;
  }
  if (!fs.existsSync(target)) {
    showProgressError(`路径不存在：${target}`);
    return;
  }
  let config = configCache;
  if (!config) {
    config = await engine.rpc('get_config', {}, 10000);
    configCache = config;
  }
  const copyMode = Boolean(config.contextMenuCopy);
  let outputRoot = target;
  let mode = 'inplace';
  if (copyMode) {
    outputRoot = config.outputDir || path.join(app.getPath('documents'), 'FileUpdate', 'Output');
    if (fs.statSync(target).isDirectory()) {
      outputRoot = path.join(outputRoot, path.basename(target) || 'FileUpdate-root');
    } else if (path.dirname(target).toLowerCase() === path.normalize(outputRoot).toLowerCase()) {
      outputRoot = path.join(outputRoot, 'FileUpdate-下载');
    }
    fs.mkdirSync(outputRoot, { recursive: true });
    mode = 'directory';
  }
  const batchTotal = Math.max(1, quickBatchTotal);
  const batchDone = quickBatchCompleted;
  const batchIndex = Math.min(batchTotal, batchDone + 1);
  quickTask = { jobId: null, path: target, output: outputRoot, terminalHandled: false };
  showProgress({
    state: 'running',
    statusText: `正在处理第 ${batchIndex}/${batchTotal} 个 · ${copyMode ? '生成安全副本' : '原地替换'}`,
    path: target,
    percent: Math.min(100, (batchDone / batchTotal) * 100),
    completed: batchDone,
    total: batchTotal,
    speed: 0,
    scanning: true,
  });
  try {
    // 默认原地覆盖；开启 contextMenuCopy 后才输出安全副本。
    const result = await engine.rpc('start_job', {
      mode,
      source: target,
      // 右键是“用户明确要求再处理一次”，不能沿用断点续跑的已完成标记。
      resetResume: true,
      ...(copyMode ? { output: outputRoot } : {}),
      options: { includeArchives: config.includeArchives !== false },
    }, 30000);
    quickTask.jobId = result.job.id;
    handleQuickJob(result.job);
    startQuickPoll();
  } catch (error) {
    quickTask = null;
    showProgressError(String(error.message || error));
  }
}

async function cancelQuickTask() {
  if (!quickTask || !quickTask.jobId || !engine) {
    closeProgressWindow();
    return;
  }
  try {
    await engine.rpc('cancel_job', { jobId: quickTask.jobId }, 10000);
    showProgress({
      ...(quickProgress || {}),
      state: 'running',
      statusText: '正在取消任务',
      path: quickTask.path,
    });
  } catch (error) {
    showProgressError(String(error.message || error));
  }
}

async function startEngine() {
  if (engineStartPromise) return engineStartPromise;
  engineStartPromise = startEngineInternal().finally(() => {
    engineStartPromise = null;
  });
  return engineStartPromise;
}

async function startEngineInternal() {
  const enginePath = EngineClient.resolveEnginePath({ app, root: ROOT });
  engine = new EngineClient({
    app,
    enginePath,
    dataDir: DATA_DIR,
    serviceOnly: WEB_ONLY,
    localOnly: PORTABLE_MODE && !portableUsesService(),
  });
  engine.on('event', (name, data) => {
    if (name === 'config') {
      configCache = data;
      if (typeof data.closeToTray === 'boolean') closeToTray = data.closeToTray;
      syncWebServer(data).catch(() => {});
    }
    if (name === 'state' && data && data.config) {
      configCache = data.config;
      if (typeof data.config.closeToTray === 'boolean') closeToTray = data.config.closeToTray;
      trayWatchRunning = Boolean(data.watch && data.watch.running);
      rebuildTrayMenu();
    }
    if (name === 'job') {
      updateTrayForJob(data);
      handleQuickJob(data);
    }
    sendToRenderer('engine:event', { name, data });
  });
  engine.on('status', (status) => {
    sendToRenderer('engine:status', status);
    if (tray) {
      tray.setToolTip('FileUpdate');
    }
    if (!status.running && webServer && webServer.isRunning()) {
      webServer.stop().then(() => {
        webInfo = null;
        sendToRenderer('web:status', { running: false });
      }).catch(() => {});
    }
    if (status.running) {
      setTimeout(async () => {
        try {
          configCache = await engine.rpc('get_config', {}, 10000);
          await syncWebServer(configCache);
        } catch { /* ignore */ }
      }, 600);
    }
  });
  engine.on('stderr', (text) => {
    sendToRenderer('engine:stderr', text);
  });
  webServer = new WebServer({
    engine,
    root: ROOT,
    dataDir: DATA_DIR,
    getConfig: () => configCache,
    onStatus: (info) => {
      webInfo = info && info.running ? info : null;
      sendToRenderer('web:status', info);
    },
  });
  try {
    await engine.start();
    sendToRenderer('engine:status', { running: true, mode: engine.mode });
    try {
      configCache = await engine.rpc('get_config', {}, 10000);
      await syncWebServer(configCache);
    } catch {
      // 配置读取失败时不影响桌面端
    }
  } catch (error) {
    sendToRenderer('engine:status', { running: false, error: String(error) });
    if (!WEB_ONLY && !process.argv.includes('--hidden')) {
      dialog.showMessageBox(mainWindow, {
        type: 'error',
        title: 'C++ 引擎启动失败',
        message: '无法启动 FileUpdate 核心引擎。',
        detail: String(error),
        buttons: ['退出', '重试'],
        defaultId: 1,
        cancelId: 0,
      }).then((result) => {
        if (result.response === 1) {
          restartEngine();
        } else {
          quitting = true;
          app.quit();
        }
      });
    }
  }
}

/**
 * IPC 调用可能早于 startEngine() 完成（例如 --inplace 早期触发渲染进程）。
 * 等待当前启动流程结束；只有真正超时或启动失败才报错。
 */
async function waitForEngineReady(timeoutMs = 30000) {
  if (engine && engine.running) return engine;
  if (!engineStartPromise) throw new Error('C++ 引擎未初始化');
  let timer = null;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`等待 C++ 引擎启动超时（${Math.round(timeoutMs / 1000)}s），请稍后重试或重启引擎`));
    }, timeoutMs);
    if (timer.unref) timer.unref();
  });
  try {
    await Promise.race([engineStartPromise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!engine || !engine.running) throw new Error('C++ 引擎未初始化');
  return engine;
}

function probeServiceWeb(config) {
  return new Promise((resolve) => {
    const port = Number(config.webPort) || 980;
    const request = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: 1200 }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        try {
          const health = JSON.parse(body);
          if (!health || health.ok !== true) return resolve(null);
          const token = String(config.webToken || '');
          // Web 端只从 URL fragment 读取 token，避免 token 进入服务器日志/Referer。
          const fragment = token ? `#token=${encodeURIComponent(token)}` : '';
          resolve({
            running: true,
            bind: config.webBind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1',
            port,
            token,
            url: `http://127.0.0.1:${port}/${fragment}`,
            localUrl: `http://127.0.0.1:${port}/${fragment}`,
            lanUrl: '',
            allowPathJobs: Boolean(config.webAllowPathJobs),
            maxUploadMb: Number(config.webMaxUploadMb) || 8192,
            startedAt: health.info && health.info.startedAt ? health.info.startedAt : Date.now(),
          });
        } catch {
          resolve(null);
        }
      });
    });
    request.on('timeout', () => { request.destroy(); resolve(null); });
    request.on('error', () => resolve(null));
  });
}

async function waitServiceWeb(config) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const info = await probeServiceWeb(config);
    if (info) return info;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return null;
}

async function syncWebServer(config) {
  if (!engine || !engine.running || !webServer) return null;
  if (webStarting) return webInfo;
  if (!config) {
    try { config = await engine.rpc('get_config', {}, 10000); } catch { return null; }
  }
  configCache = config;
  if (engine.mode === 'service' && !WEB_ONLY) {
    // 服务模式由服务的 --web-only 子进程监听端口，桌面端不能再 bind 同一端口。
    // Web-only 进程自己就是监听者，必须继续走下面的本地启动逻辑。
    if (webServer.isRunning()) {
      try { await webServer.stop(); } catch { /* ignore */ }
    }
    if (!config.webEnabled) {
      webInfo = null;
      sendToRenderer('web:status', { running: false });
      return null;
    }
    webInfo = await waitServiceWeb(config);
    sendToRenderer('web:status', webInfo || { running: false, error: '服务 Web 进程未就绪' });
    return webInfo;
  }
  if (!config.webEnabled) {
    if (webServer.isRunning()) {
      await webServer.stop();
      webInfo = null;
      sendToRenderer('web:status', { running: false });
    }
    return null;
  }
  if (webServer.isRunning() && webServer.matches(config)) {
    // 运行时关闭/开启 webAllowPathJobs 立即反映到 UI 信息与请求授权（P2-1）。
    webServer.updateAllowPathJobs(Boolean(config.webAllowPathJobs));
    webInfo = webServer.getInfo();
    sendToRenderer('web:status', webInfo);
    return webInfo;
  }
  webStarting = true;
  try {
    webInfo = await webServer.start(config);
    sendToRenderer('web:status', webInfo);
    return webInfo;
  } catch (error) {
    webInfo = null;
    sendToRenderer('web:status', { running: false, error: String(error.message || error) });
    return null;
  } finally {
    webStarting = false;
  }
}

async function transferConfigToEngine(config) {
  if (!engine || !engine.running || !config) return;
  try {
    await engine.rpc('update_config', { config }, 15000);
    configCache = await engine.rpc('get_config', {}, 10000);
    if (config.autoStartWatch && engine.mode === 'service') {
      try {
        await engine.rpc('start_watch', {
          source: config.sourceDir,
          output: config.outputDir,
          scanOnStart: config.watchScanOnStart,
        }, 30000);
      } catch {
        // 已有监控在运行时忽略。
      }
    }
    sendToRenderer('engine:event', { name: 'config', data: configCache });
  } catch {
    // 配置迁移失败不应阻断服务状态切换。
  }
}

async function restartEngine() {
  if (!engine) return startEngine();
  try {
    await engine.restart();
    sendToRenderer('engine:status', { running: true });
    configCache = await engine.rpc('get_config', {}, 10000);
    await syncWebServer(configCache);
  } catch (error) {
    sendToRenderer('engine:status', { running: false, error: String(error) });
  }
}

function updateTrayForJob(job) {
  if (!job) return;
  const terminal = ['completed', 'completed_with_warnings', 'error', 'cancelled', 'stopped'].includes(job.state);
  if (terminal && !job.watch && mainWindow && !mainWindow.isFocused()) {
    const title = job.state === 'completed' ? 'FileUpdate 已完成' : 'FileUpdate 任务结束';
    const body = job.state === 'completed'
      ? `已处理 ${job.completedFiles || 0} 个文件，失败 ${job.failed || 0} 个`
      : (job.message || job.state);
    try {
      new Notification({ title, body, icon: path.join(ROOT, 'src', 'renderer', 'assets', 'logo.png') }).show();
    } catch {
      // ignore
    }
  }
}

function createTray() {
  try {
    const icon = nativeImage.createFromPath(path.join(ROOT, 'src', 'renderer', 'assets', 'logo.png'))
      .resize({ width: 20, height: 20 });
    tray = new Tray(icon);
    tray.setToolTip('FileUpdate');
    tray.on('click', showWindow);
    tray.on('double-click', showWindow);
    rebuildTrayMenu();
  } catch {
    tray = null;
  }
}

function rebuildTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    { label: '显示主窗口', click: showWindow },
    { type: 'separator' },
    {
      label: trayWatchRunning ? '停止文件监控' : '启动文件监控',
      click: async () => {
        if (!engine || !engine.running) return;
        try {
          if (trayWatchRunning) {
            await engine.rpc('stop_watch', {}, 60000);
          } else {
            const config = configCache || {};
            await engine.rpc('start_watch', {
              source: config.sourceDir || '',
              output: config.outputDir || '',
              scanOnStart: Boolean(config.watchScanOnStart),
            }, 30000);
          }
        } catch (error) {
          showWindow();
          sendToRenderer('toast', { type: 'error', message: String(error.message || error) });
        }
        showWindow();
      },
    },
    {
      label: '打开输出目录',
      click: () => {
        const target = configCache && configCache.outputDir;
        if (target) shell.openPath(target);
      },
    },
    {
      label: '打开日志目录',
      click: () => shell.openPath(DATA_DIR),
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

async function shutdownEngine() {
  closeProgressWindow();
  if (webServer) {
    try { await webServer.dispose(); } catch { /* ignore */ }
  }
  if (!engine) return;
  try {
    await engine.stop();
  } catch {
    // ignore
  }
}

function bindIpc() {
  ipcMain.on('progress:cancel', () => cancelQuickTask());
  ipcMain.on('progress:close', () => closeProgressWindow());
  ipcMain.on('progress:open-main', () => showWindow());

  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    name: app.getName(),
    portable: PORTABLE_MODE,
    portableDir: PORTABLE_DIR,
    dataDir: DATA_DIR,
    logsDir: path.join(DATA_DIR, 'logs'),
    bootstrapDir: BOOTSTRAP_DIR,
    serviceDataDir: resolveServiceDataDir(),
    enginePath: engine ? engine.enginePath : '',
    isPackaged: app.isPackaged,
    platform: process.platform,
    pendingInplacePath,
    engineMode: engine ? engine.mode : 'local',
    serviceExe: serviceManager ? serviceManager.serviceExePath() : '',
    web: webInfo ? { ...webInfo, token: '' } : { running: false },
  }));

  ipcMain.handle('app:data-dir:set', async (_event, target) => {
    if (engine && engine.mode === 'service') {
      throw new Error('服务模式的数据目录由 Windows 服务固定，不能从桌面端修改');
    }
    if (!target || typeof target !== 'string' || !path.isAbsolute(target)) {
      throw new Error('请选择绝对路径');
    }
    const next = path.normalize(target);
    if (next.toLowerCase() === DATA_DIR.toLowerCase()) {
      return { ok: true, dataDir: DATA_DIR, restartRequired: false };
    }
    fs.mkdirSync(next, { recursive: true });
    // 迁移配置、历史、日志和断点索引；不复制上传缓存等临时数据。
    for (const name of ['config.json', 'history.json', 'logs', 'resume']) {
      const from = path.join(DATA_DIR, name);
      const to = path.join(next, name);
      try {
        if (fs.existsSync(from) && !fs.existsSync(to)) {
          fs.cpSync(from, to, { recursive: true });
        }
      } catch {
        // 单文件复制失败不影响切换，引擎会在新目录重新生成。
      }
    }
    fs.writeFileSync(DATA_LOCATION_FILE, next, 'utf8');
    updateManager.setDataDir(next);
    return { ok: true, dataDir: next, restartRequired: true };
  });

  ipcMain.handle('app:service-data-dir:set', async (_event, target) => {
    if (!target || typeof target !== 'string' || !path.isAbsolute(target)) {
      throw new Error('请选择绝对路径');
    }
    if (!serviceManager) throw new Error('服务管理器未初始化');
    await serviceManager.changeDataDir(path.normalize(target));
    return { ok: true, serviceDataDir: resolveServiceDataDir() };
  });

  ipcMain.handle('app:check-update', () => checkForUpdates());
  ipcMain.handle('app:update-status', () => updateManager.getStatus());
  ipcMain.handle('app:update-download', () => startUpdateDownload({ installAfter: false }));
  ipcMain.handle('app:update-install', () => triggerUpdateInstall());
  ipcMain.handle('app:update-cancel', () => updateManager.cancelDownload());
  ipcMain.handle('app:update-retry-install', async () => {
    const result = await updateManager.retryInstall();
    if (result.ok) scheduleQuitForUpdate();
    return result;
  });
  ipcMain.handle('app:update-open-folder', async () => {
    const status = updateManager.getStatus();
    // 文件夹便携版优先打开已校验的暂存目录，避免用户误用原始 zip。
    if (status.stagedDir && fs.existsSync(status.stagedDir)) {
      return shell.openPath(status.stagedDir);
    }
    try { fs.mkdirSync(updateManager.updatesDir, { recursive: true }); } catch { /* ignore */ }
    return shell.openPath(updateManager.updatesDir);
  });
  ipcMain.handle('app:update-open-log', () => openUpdateLog(updateManager.getStatus()));

  ipcMain.handle('app:restart', () => {
    setTimeout(() => {
      app.relaunch();
      app.exit(0);
    }, 120);
    return true;
  });

  ipcMain.handle('engine:rpc', async (_event, command, payload, timeoutMs) => {
    const client = await waitForEngineReady();
    return client.rpc(command, payload || {}, timeoutMs);
  });

  ipcMain.handle('engine:restart', async () => {
    await restartEngine();
    return true;
  });

  ipcMain.handle('web:info', async () => {
    // 服务重启/被外部拉起后，桌面端缓存可能还是 false；每次查询都探测一次。
    if (engine && engine.mode === 'service' && !WEB_ONLY) {
      const probed = await probeServiceWeb(configCache || {});
      webInfo = probed || null;
    }
    return {
      ...(webInfo || { running: false }),
      token: webInfo ? webInfo.token : '',
    };
  });

  ipcMain.handle('web:restart', async () => {
    if (!engine || !engine.running) throw new Error('C++ 引擎未运行');
    const config = await engine.rpc('get_config', {}, 10000);
    configCache = config;
    if (webServer && webServer.isRunning()) await webServer.stop();
    return syncWebServer(config);
  });

  ipcMain.handle('web:stop', async () => {
    if (webServer && webServer.isRunning()) await webServer.stop();
    webInfo = null;
    sendToRenderer('web:status', { running: false });
    return true;
  });

  ipcMain.handle('web:open', async () => {
    if (!webInfo || !webInfo.url) return false;
    await shell.openExternal(webInfo.url);
    return true;
  });

  ipcMain.handle('service:status', async () => {
    if (!serviceManager) return { installed: false, running: false, state: 'unknown' };
    return serviceManager.status();
  });
  ipcMain.handle('service:install', async () => {
    if (!serviceManager) throw new Error('服务管理器未初始化');
    const before = configCache ? { ...configCache } : await engine.rpc('get_config', {}, 10000);
    const result = PORTABLE_MODE
      ? await serviceManager.installPortable()
      : await serviceManager.install();
    if (PORTABLE_MODE) {
      fs.writeFileSync(PORTABLE_SERVICE_MARKER, new Date().toISOString(), 'utf8');
    }
    await restartEngine();
    await transferConfigToEngine(before);
    return result;
  });
  ipcMain.handle('service:uninstall', async () => {
    if (!serviceManager) throw new Error('服务管理器未初始化');
    const before = configCache ? { ...configCache } : await engine.rpc('get_config', {}, 10000);
    const result = await serviceManager.uninstall();
    if (PORTABLE_MODE) {
      try { fs.unlinkSync(PORTABLE_SERVICE_MARKER); } catch { /* ignore */ }
    }
    await restartEngine();
    await transferConfigToEngine(before);
    return result;
  });
  ipcMain.handle('service:start', async () => {
    if (!serviceManager) throw new Error('服务管理器未初始化');
    const before = configCache ? { ...configCache } : null;
    const result = await serviceManager.start();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await restartEngine();
    if (before) await transferConfigToEngine(before);
    return result;
  });
  ipcMain.handle('service:stop', async () => {
    if (!serviceManager) throw new Error('服务管理器未初始化');
    const before = configCache ? { ...configCache } : null;
    const result = await serviceManager.stop();
    await new Promise((resolve) => setTimeout(resolve, 800));
    await restartEngine();
    if (before) await transferConfigToEngine(before);
    return result;
  });

  ipcMain.handle('dialog:choose-folder', async (_event, options = {}) => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: options.title || '选择目录',
      defaultPath: options.defaultPath || undefined,
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: '选择此目录',
    });
    return result.canceled ? null : result.filePaths[0];
  });

  ipcMain.handle('dialog:choose-files', async (_event, options = {}) => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: options.title || '选择文件',
      defaultPath: options.defaultPath || undefined,
      properties: ['openFile', 'multiSelections'],
      buttonLabel: '选择',
    });
    return result.canceled ? [] : result.filePaths;
  });

  ipcMain.handle('dialog:save-text', async (_event, options = {}) => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: options.title || '保存文件',
      defaultPath: options.defaultPath || 'FileUpdate-log.txt',
      filters: options.filters || [{ name: '文本文件', extensions: ['txt', 'log'] }],
    });
    if (result.canceled || !result.filePath) return null;
    fs.writeFileSync(result.filePath, options.content || '', 'utf8');
    return result.filePath;
  });

  ipcMain.handle('shell:open-path', async (_event, target) => {
    if (!target) return '路径为空';
    const error = await shell.openPath(target);
    return error || null;
  });

  ipcMain.handle('shell:reveal-path', (_event, target) => {
    if (target) shell.showItemInFolder(target);
  });

  ipcMain.handle('shell:open-log-folder', () => shell.openPath(path.join(DATA_DIR, 'logs')));

  ipcMain.handle('fs:stat', (_event, target) => {
    try {
      const stat = fs.statSync(target);
      return { exists: true, isDirectory: stat.isDirectory(), size: stat.size };
    } catch {
      return { exists: false, isDirectory: false, size: 0 };
    }
  });

  ipcMain.handle('app:set-login', (_event, enabled) => {
    if (!app.isPackaged) return { ok: false, message: '开发模式下不写入开机启动项' };
    app.setLoginItemSettings({
      openAtLogin: Boolean(enabled),
      openAsHidden: true,
      path: process.execPath,
      args: ['--hidden'],
    });
    return { ok: true, value: app.getLoginItemSettings().openAtLogin };
  });

  ipcMain.handle('app:set-context-menu', (_event, enabled) => {
    if (!app.isPackaged) return { ok: false, message: '开发模式下不写入资源管理器右键菜单' };
    return setContextMenu(Boolean(enabled));
  });

  ipcMain.handle('app:set-close-behavior', (_event, value) => {
    closeToTray = Boolean(value);
    return true;
  });

  ipcMain.handle('app:notify', (_event, payload = {}) => {
    try {
      new Notification({
        title: payload.title || 'FileUpdate',
        body: payload.body || '',
        icon: path.join(ROOT, 'src', 'renderer', 'assets', 'logo.png'),
        silent: Boolean(payload.silent),
      }).show();
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('app:open-external', (_event, url) => {
    if (/^https?:/i.test(url || '')) return shell.openExternal(url);
    return null;
  });

  ipcMain.handle('app:quit', () => {
    quitting = true;
    app.quit();
  });

  ipcMain.handle('window:minimize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (configCache && configCache.minimizeToTray && tray) mainWindow.hide();
    else mainWindow.minimize();
  });
  ipcMain.handle('window:toggle-maximize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return mainWindow.isMaximized();
  });
  ipcMain.handle('window:close', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  });
  ipcMain.handle('window:show', () => showWindow());
}

async function setContextMenu(enabled) {
  const exe = process.execPath;
  const command = `"${exe}" --inplace "%1"`;
  const keys = [
    'HKCU\\Software\\Classes\\Directory\\shell\\FileUpdate',
    'HKCU\\Software\\Classes\\*\\shell\\FileUpdate',
  ];
  const run = (args) => new Promise((resolve) => {
    execFile('reg.exe', args, { windowsHide: true }, (error, _stdout, stderr) => {
      resolve({ ok: !error, message: error ? (stderr || String(error)) : '' });
    });
  });
  let ok = true;
  let message = '';
  for (const key of keys) {
    if (enabled) {
      for (const args of [
        ['add', key, '/ve', '/d', 'FileUpdate', '/f'],
        ['add', key, '/v', 'Icon', '/d', `${exe},0`, '/f'],
        ['add', `${key}\\command`, '/ve', '/d', command, '/f'],
      ]) {
        const result = await run(args);
        if (!result.ok) { ok = false; message = result.message; }
      }
    } else {
      const result = await run(['delete', key, '/f']);
      if (!result.ok && !/unable to find/i.test(result.message)) {
        ok = false;
        message = result.message;
      }
    }
  }
  return { ok, value: enabled, message };
}

/**
 * MSI 安装不会执行 NSIS 的 customInstall。
 * 首次启动安装版时补一次右键菜单，并用 marker 避免覆盖用户后续手动关闭。
 */
async function ensureUserCertificateTrust() {
  writeUpdateLog({
    event: 'cert-check-start',
    packaged: app.isPackaged,
    portable: PORTABLE_MODE,
    resources: process.resourcesPath,
  });
  if (!app.isPackaged) return;
  const certificatePath = path.join(process.resourcesPath, 'cert', 'FileUpdate-SelfSigned.cer');
  writeUpdateLog({ event: 'cert-check-file', path: certificatePath, exists: fs.existsSync(certificatePath) });
  if (!fs.existsSync(certificatePath)) return;
  // certutil 是 Windows 自带受信任程序，不会像自签名辅助 exe 那样
  // 在证书尚未受信任时被 SmartScreen 卡住。首次导入可能需要几秒，
  // 但调用方已放到后台，不阻塞窗口和引擎启动。
  const thumbprint = '61901A0CA21455F60A7A188EEC1E9AB0757788D5';
  const hasCert = (store) => new Promise((resolve) => {
    execFile('certutil.exe', ['-user', '-verifystore', store, thumbprint], { windowsHide: true }, (error) => resolve(!error));
  });
  const addCert = (store) => new Promise((resolve) => {
    execFile('certutil.exe', ['-user', '-addstore', '-f', store, certificatePath], { windowsHide: true }, (error, _stdout, stderr) => {
      writeUpdateLog({ event: 'cert-add', store, ok: !error, error: error ? String(error.message || error) : '', stderr: String(stderr || '') });
      resolve(!error);
    });
  });
  if (!(await hasCert('Root')) && await addCert('Root')) {
    writeUpdateLog({ event: 'cert-trust', store: 'CurrentUser/Root', thumbprint });
  }
  if (!(await hasCert('TrustedPublisher')) && await addCert('TrustedPublisher')) {
    writeUpdateLog({ event: 'cert-trust', store: 'CurrentUser/TrustedPublisher', thumbprint });
  }
}

async function ensureInstalledContextMenu() {
  if (PORTABLE_MODE || !app.isPackaged) return;
  const marker = path.join(app.getPath('userData'), 'context-menu.initialized');
  const hklmKey = 'HKLM\\Software\\Classes\\Directory\\shell\\FileUpdate\\command';
  const hkcuKey = 'HKCU\\Software\\Classes\\Directory\\shell\\FileUpdate\\command';

  const regExists = (key) => new Promise((resolve) => {
    execFile('reg.exe', ['query', key], { windowsHide: true }, (error) => resolve(!error));
  });

  // MSI 安装使用 HKLM 全局菜单。若机器上还残留旧 NSIS 的 HKCU 菜单，
  // 它可能指向已被卸载的旧目录，导致右键“没反应”，这里主动清掉。
  if (await regExists(hklmKey)) {
    // HKLM 已有 MSI 注册的全局菜单时，HKCU 里的同名项会覆盖它（指向旧目录/
    // 便携解包目录，导致“右键菜单不可用/图标错误”），连便携版的
    // FileUpdatePortable 一起清掉。
    for (const key of [
      'HKCU\\Software\\Classes\\Directory\\shell\\FileUpdate',
      'HKCU\\Software\\Classes\\*\\shell\\FileUpdate',
      'HKCU\\Software\\Classes\\Directory\\shell\\FileUpdatePortable',
      'HKCU\\Software\\Classes\\*\\shell\\FileUpdatePortable',
    ]) {
      await new Promise((resolve) => {
        execFile('reg.exe', ['delete', key, '/f'], { windowsHide: true }, () => resolve());
      });
    }
    try { fs.writeFileSync(marker, new Date().toISOString(), 'utf8'); } catch { /* ignore */ }
    return;
  }

  if (fs.existsSync(marker)) return;
  if (!(await regExists(hkcuKey))) {
    await setContextMenu(true);
  }
  try {
    fs.writeFileSync(marker, new Date().toISOString(), 'utf8');
  } catch {
    // 标记写入失败不影响菜单本身。
  }
}
