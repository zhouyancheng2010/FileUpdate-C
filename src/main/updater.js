'use strict';

// ============================================================================
// FileUpdate 在线更新管理器
//
// 职责（全部在主进程执行，renderer 只能通过 preload 白名单调用）：
//   1. 读取 Release 的 update.json，比较版本并选择与当前安装类型匹配的资产
//   2. 下载到 <DATA_DIR>/updates，显示进度，校验文件大小
//   3. 校验 SHA-256 与 Authenticode 签名（固定证书指纹）
//   4. MSI / NSIS：启动一个提权的独立 PowerShell 助手，等待主程序退出后
//      停止服务、静默安装、恢复服务、启动应用并做健康检查
//   5. 便携版：只下载 + 校验，不替换正在运行的 exe，给出明确的人工替换说明
//
// 安全边界：
//   - 只接受 HTTPS（本机回环地址只在显式 allowInsecureHttp 时允许，供本地测试）
//   - SHA-256 与清单 size 必须匹配
//   - Authenticode 签名证书指纹必须等于 SIGNER_THUMBPRINT
//   - 不携带 GitHub Token；不执行清单里的任意命令；安装命令参数全部由本地生成
//   - 同一时间只允许一个下载/安装任务
// ============================================================================

const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFile } = require('child_process');
const { once } = require('events');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const UPDATE_REPO = 'zhouyancheng2010/FileUpdate-C';
const UPDATE_PAGE = `https://github.com/${UPDATE_REPO}/releases`;
const UPDATE_API = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
const UPDATE_MANIFEST_URL = process.env.FU_UPDATE_MANIFEST_URL ||
  `https://github.com/${UPDATE_REPO}/releases/latest/download/update.json`;
const SIGNER_THUMBPRINT = '61901A0CA21455F60A7A188EEC1E9AB0757788D5';
const SERVICE_NAME = 'FileUpdateService';

const MAX_MANIFEST_BYTES = 1024 * 1024;
// 安装包上限只是防御性限制，正常 MSI/NSIS 约 100MB。
const MAX_INSTALLER_BYTES = 4 * 1024 * 1024 * 1024;
// 文件夹便携包的 ZIP 解析限制（防 ZIP 炸弹/异常包）。
const MAX_ZIP_ENTRIES = 5000;
const MAX_ZIP_ENTRY_BYTES = 1024 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_SIGNATURE = 0x04034b50;
const MAX_REDIRECTS = 5;
const CHECK_TIMEOUT_MS = 15000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 45000;
// Get-AuthenticodeSignature 对 100MB+ 安装包在部分机器上需要 30–60s，给足余量。
const SIGNATURE_TIMEOUT_MS = 120000;

const KIND_LABEL = {
  msi: 'MSI 安装版',
  nsis: 'NSIS 安装版',
  portable: '单文件便携版',
  portableFolder: '文件夹便携版',
  development: '开发模式',
  unknown: '未知安装方式',
};

const EXPECTED_EXT = {
  msi: '.msi',
  nsis: '.exe',
  portable: '.exe',
  portableFolder: '.zip',
};

function normalizeVersion(value) {
  const match = String(value || '').trim().replace(/^v/i, '').match(/^\d+(?:\.\d+){0,3}/);
  return match ? match[0] : '';
}

function compareVersions(left, right) {
  const a = normalizeVersion(left).split('.').map((part) => Number(part) || 0);
  const b = normalizeVersion(right).split('.').map((part) => Number(part) || 0);
  for (let index = 0; index < Math.max(a.length, b.length, 3); index += 1) {
    const difference = (a[index] || 0) - (b[index] || 0);
    if (difference !== 0) return difference > 0 ? 1 : -1;
  }
  return 0;
}

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

/**
 * 只允许 HTTPS；HTTP 仅在本机回环且调用方显式开启时允许（测试用）。
 */
function assertSafeUrl(raw, { allowInsecureHttp = false } = {}) {
  let url;
  try {
    url = new URL(String(raw || ''));
  } catch {
    throw new Error('更新地址无效');
  }
  if (url.username || url.password) throw new Error('更新地址不得包含用户名或密码');
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && allowInsecureHttp && isLoopbackHost(url.hostname)) return url;
  throw new Error(`更新地址必须使用 HTTPS：${url.protocol}//${url.hostname}`);
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function openResponse(rawUrl, {
  allowInsecureHttp = false,
  timeoutMs = CHECK_TIMEOUT_MS,
  headers = {},
  redirects = 0,
} = {}) {
  return new Promise((resolve, reject) => {
    const url = assertSafeUrl(rawUrl, { allowInsecureHttp });
    const transport = url.protocol === 'http:' ? http : https;
    const request = transport.get(url, {
      headers: {
        'User-Agent': 'FileUpdate-Updater/1.0',
        ...headers,
      },
      timeout: timeoutMs,
    }, (response) => {
      const status = Number(response.statusCode) || 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        if (redirects >= MAX_REDIRECTS) {
          reject(new Error('更新地址重定向次数过多'));
          return;
        }
        let next;
        try {
          next = new URL(response.headers.location, url).toString();
        } catch {
          reject(new Error('更新地址重定向无效'));
          return;
        }
        openResponse(next, { allowInsecureHttp, timeoutMs, headers, redirects: redirects + 1 })
          .then(resolve, reject);
        return;
      }
      if (status < 200 || status >= 300) {
        response.resume();
        reject(new Error(`HTTP ${status}${status === 404 ? '（资源不存在）' : ''}`));
        return;
      }
      resolve({ response, url: url.toString() });
    });
    request.on('timeout', () => request.destroy(new Error('网络请求超时')));
    request.on('error', reject);
  });
}

async function readJsonResponse(response, maxBytes = MAX_MANIFEST_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > maxBytes) {
      response.destroy();
      throw new Error('服务端返回的数据过大');
    }
    chunks.push(chunk);
  }
  const text = stripBom(Buffer.concat(chunks).toString('utf8'));
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('服务端返回的不是有效 JSON');
  }
}

async function fetchJson(rawUrl, options = {}) {
  const { response } = await openResponse(rawUrl, {
    ...options,
    headers: { Accept: 'application/vnd.github+json', ...(options.headers || {}) },
  });
  return readJsonResponse(response, options.maxBytes || MAX_MANIFEST_BYTES);
}

function sanitizeFilename(rawUrl, kind) {
  let name = '';
  try {
    const parts = new URL(String(rawUrl)).pathname.split('/').filter(Boolean);
    name = decodeURIComponent(parts[parts.length - 1] || '');
  } catch {
    name = '';
  }
  name = String(name)
    .replace(/[^A-Za-z0-9._\- ]+/g, '_')
    .replace(/[ .]+$/g, '')
    .slice(0, 140);
  const extension = EXPECTED_EXT[kind] || '';
  if (!name || (extension && !name.toLowerCase().endsWith(extension))) {
    name = `FileUpdate-${kind || 'update'}${extension}`;
  }
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `update-${name}`;
  return name;
}

function normalizeAsset(raw, kind, options = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const rawUrl = raw.url || raw.browser_download_url || '';
  if (!rawUrl) return null;
  assertSafeUrl(rawUrl, options);
  const sha256 = String(raw.sha256 || raw.digest || '')
    .trim()
    .replace(/^sha256:/i, '')
    .toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('更新清单缺少有效的 SHA-256');
  const size = Number(raw.size || raw.bytes || 0);
  if (!Number.isFinite(size) || size <= 0) throw new Error('更新清单缺少有效的文件大小');
  if (size > MAX_INSTALLER_BYTES) throw new Error('更新包大小超出允许范围');
  return {
    kind,
    url: String(rawUrl),
    sha256,
    size,
    filename: sanitizeFilename(rawUrl, kind),
  };
}

/**
 * 解析 update.json。资产只按当前安装类型精确匹配，绝不跨类型安装。
 */
function parseManifest(manifest, kind, options = {}) {
  if (!manifest || typeof manifest !== 'object') throw new Error('更新清单格式无效');
  const latest = normalizeVersion(manifest.version || manifest.tag_name);
  if (!latest) throw new Error('update.json 缺少有效版本号');

  const assets = manifest.assets && typeof manifest.assets === 'object' ? manifest.assets : {};
  let asset = null;
  let assetError = '';
  if (!EXPECTED_EXT[kind]) {
    assetError = `当前安装方式（${KIND_LABEL[kind] || kind}）不支持自动更新`;
  } else if (!assets[kind]) {
    assetError = `更新清单没有 ${KIND_LABEL[kind] || kind} 对应的安装包`;
  } else {
    try {
      asset = normalizeAsset(assets[kind], kind, options);
    } catch (error) {
      assetError = error.message;
    }
  }

  const declaredThumbprint = String(manifest.certificateThumbprint || '')
    .replace(/\s+/g, '')
    .toUpperCase();
  const thumbprintError = declaredThumbprint && declaredThumbprint !== SIGNER_THUMBPRINT
    ? '更新清单声明的签名证书与内置固定指纹不一致'
    : '';
  const minVersion = normalizeVersion(manifest.minVersion);
  const currentVersion = normalizeVersion(options.currentVersion);
  // minVersion 表示“允许自动升级的最低客户端版本”。低于它说明跨度太大，
  // 必须让用户手动下载完整安装包，不能继续走自动安装。
  const minVersionError = minVersion && currentVersion && compareVersions(currentVersion, minVersion) < 0
    ? `当前版本 v${currentVersion} 低于更新清单要求的最低版本 v${minVersion}，请手动下载完整安装包升级`
    : '';
  const canDownload = Boolean(asset) && !thumbprintError && !minVersionError;
  const canAutoInstall = canDownload && (kind === 'msi' || kind === 'nsis');

  return {
    version: latest,
    channel: String(manifest.channel || 'stable'),
    minVersion,
    minVersionError,
    publishedAt: String(manifest.publishedAt || ''),
    pageUrl: String(manifest.pageUrl || UPDATE_PAGE),
    notes: String(manifest.notes || '').slice(0, 6000),
    asset,
    assetError,
    thumbprintError,
    canDownload,
    canAutoInstall,
  };
}

function pickApiAsset(assets, kind) {
  const list = Array.isArray(assets) ? assets : [];
  const tests = {
    msi: (name) => /\.msi$/i.test(name),
    nsis: (name) => /setup.*\.exe$/i.test(name) || /-setup-/i.test(name),
    portable: (name) => /portable.*\.exe$/i.test(name) && !/setup/i.test(name),
    portableFolder: (name) => /\.zip$/i.test(name) && /portable/i.test(name),
  };
  const test = tests[kind];
  if (!test) return null;
  return list.find((item) => item && test(String(item.name || ''))) || null;
}

/**
 * update.json 不可用时的回退：GitHub Release API。
 * 如果 API 提供 digest，就仍然可以自动下载；否则只给出手动下载入口。
 */
function parseReleaseApi(release, kind, options = {}) {
  if (!release || typeof release !== 'object') throw new Error('发布记录格式无效');
  const latest = normalizeVersion(release.tag_name || release.name);
  if (!latest) throw new Error('发布记录缺少有效版本号');
  const rawAsset = pickApiAsset(release.assets, kind);
  let asset = null;
  let assetError = '';
  if (!rawAsset) {
    assetError = `该发布没有 ${KIND_LABEL[kind] || kind} 对应的安装包`;
  } else {
    try {
      asset = normalizeAsset({
        url: rawAsset.browser_download_url,
        size: rawAsset.size,
        digest: rawAsset.digest,
      }, kind, options);
    } catch (error) {
      assetError = error.message;
    }
  }
  const canDownload = Boolean(asset);
  return {
    version: latest,
    channel: 'stable',
    minVersion: '',
    minVersionError: '',
    publishedAt: String(release.published_at || ''),
    pageUrl: String(release.html_url || UPDATE_PAGE),
    notes: String(release.body || '').slice(0, 6000),
    asset,
    assetError,
    thumbprintError: '',
    canDownload,
    canAutoInstall: canDownload && (kind === 'msi' || kind === 'nsis'),
    source: 'api',
  };
}

function runCollect(file, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, {
      windowsHide: true,
      timeout,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error,
      });
    });
  });
}

function programFilesDirs() {
  return [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.ProgramW6432,
  ].filter(Boolean);
}

function normalizeWinPath(value) {
  let text = String(value || '').trim();
  if (!text) return '';
  text = text.replace(/[\\/]+$/, '').replace(/\//g, '\\');
  return text.toLowerCase();
}

function isPathInside(candidate, root) {
  const child = normalizeWinPath(candidate);
  const parent = normalizeWinPath(root);
  if (!child || !parent) return false;
  return child === parent || child.startsWith(`${parent}\\`);
}

/**
 * 从注册表值里取出 Windows 路径：
 *   "C:\Program Files\FileUpdate\FileUpdate.exe",0  ->  C:\Program Files\FileUpdate\FileUpdate.exe
 * 非绝对路径（例如 ARP 图标名）返回空串，避免误判。
 */
function extractWindowsPath(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const quoted = text.match(/^"([^"]+)"/);
  const raw = (quoted ? quoted[1] : text.replace(/,\s*-?\d+$/, '')).trim();
  if (/^[A-Za-z]:[\\/]/.test(raw) || /^\\\\/.test(raw)) return raw;
  return '';
}

function readRegistryValue(blockBody, name) {
  const pattern = new RegExp(`^\\s*${name}\\s+REG_[A-Z0-9_]+\\s*(.*)$`, 'im');
  const match = blockBody.match(pattern);
  return match ? match[1].trim() : '';
}

/**
 * 解析 `reg query ... /s /f FileUpdate` 的输出。
 * 关键点：必须按“单个卸载键块”解析，不能因为输出里出现过 WindowsInstaller=0x0
 * 就把整段结果否定；也不能因为机器上有任意 FileUpdate MSI 记录就把别的安装目录判成 MSI。
 */
function parseMsiUninstallRecords(stdout, installRoot, { programDirs = programFilesDirs() } = {}) {
  const lines = String(stdout || '').split(/\r?\n/);
  const blocks = [];
  let current = null;
  for (const line of lines) {
    if (/^HKEY_[A-Z_]+\\/i.test(line.trim())) {
      current = { key: line.trim(), body: '' };
      blocks.push(current);
      continue;
    }
    if (current) current.body += `${line}\n`;
  }

  const hasRoot = Boolean(installRoot);
  const rootUnderProgramFiles = hasRoot
    && programDirs.map(normalizeWinPath).some((dir) => isPathInside(installRoot, dir));
  const records = [];
  for (const block of blocks) {
    if (!/[\\/]Uninstall[\\/]/i.test(block.key)) continue;
    const displayName = readRegistryValue(block.body, 'DisplayName');
    if (!displayName || displayName.toLowerCase() !== 'fileupdate') continue;
    const windowsInstaller = readRegistryValue(block.body, 'WindowsInstaller');
    if (!/^0x0*1$/i.test(windowsInstaller)) continue;

    const locations = ['InstallLocation', 'InstallDir', 'DisplayIcon', 'UninstallString', 'InstallSource']
      .map((name) => extractWindowsPath(readRegistryValue(block.body, name)))
      .filter(Boolean);
    if (hasRoot) {
      if (locations.length > 0) {
        // 注册项带有位置字段时，必须指向当前安装根，否则属于别的安装。
        if (!locations.some((location) => isPathInside(location, installRoot))) continue;
      } else if (!rootUnderProgramFiles) {
        // 没有位置字段，只接受 Program Files 下的保守回退（本项目 MSI 的
        // InstallLocation 实际为空）。
        continue;
      }
    }
    records.push({
      key: block.key,
      displayName,
      displayVersion: readRegistryValue(block.body, 'DisplayVersion'),
      locations,
    });
  }
  return records;
}

async function hasMsiRegistration(installRoot) {
  if (process.platform !== 'win32') return false;
  const roots = [
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  for (const root of roots) {
    const result = await runCollect('reg.exe', ['query', root, '/s', '/f', 'FileUpdate'], 20000);
    if (!result.stdout) continue;
    if (parseMsiUninstallRecords(result.stdout, installRoot, { programDirs: programFilesDirs() }).length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * 安装类型判定顺序（顺序即安全边界）：
 *   文件夹便携（FileUpdate-Data / FileUpdatePortable.exe）
 *   → 单文件便携（PORTABLE_EXECUTABLE_DIR）
 *   → NSIS（安装根下的 Uninstall FileUpdate.exe）
 *   → MSI（只认安装根匹配的卸载注册项）
 *   → unknown
 * 便携标记必须先于注册表判断，否则本机历史 MSI 记录会把便携目录误判成 MSI。
 */
async function detectInstallKind({
  app,
  installRoot,
  portable = false,
  probeMsi = hasMsiRegistration,
} = {}) {
  if (!app || app.isPackaged !== true) return 'development';
  if (!installRoot) return 'unknown';
  if (fs.existsSync(path.join(installRoot, 'FileUpdate-Data'))
    || fs.existsSync(path.join(installRoot, 'FileUpdatePortable.exe'))) {
    return 'portableFolder';
  }
  if (portable) return 'portable';
  if (fs.existsSync(path.join(installRoot, 'Uninstall FileUpdate.exe'))) return 'nsis';
  if (typeof probeMsi === 'function') {
    try {
      if (await probeMsi(installRoot)) return 'msi';
    } catch { /* 注册表不可读时退回 unknown，不冒险自动安装 */ }
  }
  return 'unknown';
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function safeEqualHex(left, right) {
  const a = Buffer.from(String(left || '').toLowerCase(), 'utf8');
  const b = Buffer.from(String(right || '').toLowerCase(), 'utf8');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function powerShellQuote(value) {
  return `'${String(value == null ? '' : value).replace(/'/g, "''")}'`;
}

const SIGNATURE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  '$target = $env:FU_UPDATE_ASSET',
  '$signature = Get-AuthenticodeSignature -LiteralPath $target',
  '$certificate = $signature.SignerCertificate',
  '$thumbprint = ""',
  '$subject = ""',
  '$notAfter = ""',
  'if ($null -ne $certificate) {',
  '  $thumbprint = [string]$certificate.Thumbprint',
  '  $subject = [string]$certificate.Subject',
  '  $notAfter = $certificate.NotAfter.ToUniversalTime().ToString("o")',
  '}',
  '$productVersion = ""',
  'try { $productVersion = [string](Get-Item -LiteralPath $target).VersionInfo.ProductVersion } catch {}',
  '[pscustomobject]@{',
  '  status = [string]$signature.Status;',
  '  statusMessage = [string]$signature.StatusMessage;',
  '  thumbprint = $thumbprint;',
  '  subject = $subject;',
  '  notAfter = $notAfter;',
  '  productVersion = $productVersion',
  '} | ConvertTo-Json -Compress',
].join('\n');

/**
 * 用 Windows PowerShell 的 Get-AuthenticodeSignature 读取签名。
 * 返回原始状态，是否接受由 evaluateSignature 决定。
 */
function verifyAuthenticode(filePath) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('Authenticode 校验仅支持 Windows'));
      return;
    }
    execFile('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-Command', SIGNATURE_SCRIPT,
    ], {
      windowsHide: true,
      timeout: SIGNATURE_TIMEOUT_MS,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
      env: { ...process.env, FU_UPDATE_ASSET: filePath },
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || stdout || error.message || '').trim();
        reject(new Error(`无法读取数字签名：${detail || 'PowerShell 执行失败'}`));
        return;
      }
      try {
        const info = JSON.parse(stripBom(String(stdout || '').trim()));
        resolve(info);
      } catch {
        reject(new Error('数字签名校验返回了无法解析的结果'));
      }
    });
  });
}

/**
 * 只接受固定指纹的签名：
 *   Valid            -> 通过
 *   UnknownError /
 *   NotTrusted       -> 指纹匹配时通过，但标记“证书链未受信任”
 *   HashMismatch 等  -> 拒绝
 */
function evaluateSignature(info, expectedThumbprint = SIGNER_THUMBPRINT) {
  const source = info || {};
  const status = String(source.status || source.Status || '').trim();
  const thumbprint = String(source.thumbprint || source.Thumbprint || '')
    .replace(/\s+/g, '')
    .toUpperCase();
  const base = {
    status,
    statusMessage: String(source.statusMessage || source.StatusMessage || ''),
    thumbprint,
    subject: String(source.subject || source.Subject || ''),
    notAfter: String(source.notAfter || source.NotAfter || ''),
    productVersion: String(source.productVersion || source.ProductVersion || ''),
  };
  if (!thumbprint) {
    return { ...base, ok: false, trusted: false, reason: '安装包没有有效的 Authenticode 签名' };
  }
  if (thumbprint !== String(expectedThumbprint || '').toUpperCase()) {
    return { ...base, ok: false, trusted: false, reason: '签名证书指纹与内置固定指纹不一致' };
  }
  if (status === 'Valid') {
    return { ...base, ok: true, trusted: true };
  }
  if (status === 'UnknownError' || status === 'NotTrusted') {
    return {
      ...base,
      ok: true,
      trusted: false,
      warning: '签名指纹与固定值一致，但本机尚未信任该自签名证书',
    };
  }
  return {
    ...base,
    ok: false,
    trusted: false,
    reason: `签名状态无效：${status || '未知'}${base.statusMessage ? `（${base.statusMessage}）` : ''}`,
  };
}

function readVersionFromExe(exePath) {
  // 仅用于测试辅助；正式健康检查在提权助手中通过 VersionInfo 完成。
  return String(exePath || '');
}

function buildInstallerPlan({
  kind,
  assetPath,
  installRoot,
  msiLog,
}) {
  if (!fs.existsSync(assetPath)) throw new Error('更新包不存在');
  if (!installRoot || !path.isAbsolute(installRoot)) throw new Error('安装目录无效');
  if (kind === 'msi') {
    return {
      file: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'msiexec.exe'),
      args: [
        '/i', `"${assetPath}"`,
        '/qn', '/norestart',
        '/l*v', `"${msiLog}"`,
        `APPLICATIONFOLDER="${installRoot}"`,
      ],
      display: `msiexec /i "${assetPath}" /qn /norestart APPLICATIONFOLDER="${installRoot}"`,
    };
  }
  if (kind === 'nsis') {
    return {
      file: assetPath,
      // NSIS 的 /D 必须是最后一个参数，且值本身不使用引号。
      args: ['/S', `/D=${installRoot}`],
      display: `"${assetPath}" /S /D=${installRoot}`,
    };
  }
  throw new Error(`不支持的安装类型：${kind}`);
}

/**
 * 生成提权助手脚本。脚本里的所有路径都来自本地主进程，不来自更新清单。
 */
function buildApplyScript(plan) {
  const q = powerShellQuote;
  const lines = [];
  const add = (...values) => lines.push(...values);
  add(
    '$ErrorActionPreference = \'Continue\'',
    '$ProgressPreference = \'SilentlyContinue\'',
    `$Version = ${q(plan.version)}`,
    `$FromVersion = ${q(plan.fromVersion)}`,
    `$Kind = ${q(plan.kind)}`,
    `$Asset = ${q(plan.assetPath)}`,
    `$InstallRoot = ${q(plan.installRoot)}`,
    `$DataDir = ${q(plan.dataDir)}`,
    `$UpdatesDir = ${q(plan.updatesDir)}`,
    `$AppPid = ${Number(plan.appPid) || 0}`,
    `$ResultPath = ${q(plan.resultPath)}`,
    `$HandshakePath = ${q(plan.handshakePath)}`,
    `$PendingPath = ${q(plan.pendingPath)}`,
    `$LogPath = ${q(plan.logPath)}`,
    `$MsiLog = ${q(plan.msiLog)}`,
    `$ExpectedSha256 = ${q(plan.sha256 || '')}`,
    `$ExpectedSize = ${Number(plan.size) || 0}`,
    `$ExpectedThumbprint = ${q(plan.thumbprint || SIGNER_THUMBPRINT)}`,
    `$Size = $ExpectedSize`,
    `$ServiceName = ${q(plan.serviceName || SERVICE_NAME)}`,
    `$AppExe = Join-Path $InstallRoot 'FileUpdate.exe'`,
    '$DryRun = ($env:FU_UPDATE_DRY_RUN -eq \'1\')',
    '',
    'function Write-UpdateLog([string]$Message) {',
    '  try {',
    '    Add-Content -LiteralPath $LogPath -Value ((Get-Date).ToString(\'o\') + \' \' + $Message) -Encoding UTF8',
    '  } catch {}',
    '}',
    '',
    'function Write-Result([bool]$Ok, [bool]$Installed, [string]$Message, [int]$ExitCode, [string]$InstalledVersion, $ServiceRunning, $WebHealthy) {',
    '  try {',
    '    $payload = [ordered]@{',
    '      at = (Get-Date).ToUniversalTime().ToString(\'o\')',
    '      ok = $Ok',
    '      installed = $Installed',
    '      dryRun = $DryRun',
    '      fromVersion = $FromVersion',
    '      targetVersion = $Version',
    '      installedVersion = [string]$InstalledVersion',
    '      kind = $Kind',
    '      exitCode = $ExitCode',
    '      serviceRunning = $ServiceRunning',
    '      webHealthy = $WebHealthy',
    '      message = $Message',
    '      installerPath = $Asset',
    '      sha256 = $ExpectedSha256',
    '      size = $Size',
    '      logPath = $LogPath',
    '      msiLog = $MsiLog',
    '      acknowledged = $false',
    '    }',
    '    $json = $payload | ConvertTo-Json -Depth 5',
    '    $temporary = $ResultPath + \'.tmp\'',
    '    [IO.File]::WriteAllText($temporary, $json, (New-Object System.Text.UTF8Encoding($false)))',
    '    Remove-Item -LiteralPath $ResultPath -Force -ErrorAction SilentlyContinue',
    '    Move-Item -LiteralPath $temporary -Destination $ResultPath -Force',
    '  } catch { }',
    '  try { Remove-Item -LiteralPath $PendingPath -Force -ErrorAction SilentlyContinue } catch {}',
    '}',
    '',
    'function Start-UserApp {',
    '  if (-not (Test-Path -LiteralPath $AppExe)) { return }',
    '  try {',
    '    # 助手是提权进程，直接启动 app 会得到高完整性令牌；通过 explorer 以当前用户身份启动。',
    '    Start-Process -FilePath \'explorer.exe\' -ArgumentList (\'"\' + $AppExe + \'"\') | Out-Null',
    '    Write-UpdateLog \'app-started\'',
    '  } catch {',
    '    Write-UpdateLog (\'app-start-failed: \' + $_.Exception.Message)',
    '  }',
    '}',
    '',
    'function Stop-RemainingProcesses {',
    '  foreach ($name in @(\'FileUpdate.exe\', \'javaw.exe\', \'java.exe\')) {',
    '    try {',
    '      $processes = Get-CimInstance Win32_Process -Filter ("Name = \'" + $name + "\'") -ErrorAction SilentlyContinue',
    '      foreach ($item in @($processes)) {',
    '        if ($item.ExecutablePath -and $item.ExecutablePath.StartsWith($InstallRoot, [StringComparison]::OrdinalIgnoreCase)) {',
    '          Write-UpdateLog (\'stopping \' + $name + \' pid=\' + $item.ProcessId)',
    '          Stop-Process -Id $item.ProcessId -Force -ErrorAction SilentlyContinue',
    '        }',
    '      }',
    '    } catch { Write-UpdateLog (\'process-scan-failed: \' + $_.Exception.Message) }',
    '  }',
    '}',
    '',
    'function Convert-PsVersion([string]$Text) {',
    '  $match = [regex]::Match([string]$Text, \'\\d+(?:\\.\\d+){0,3}\')',
    '  if (-not $match.Success) { return $null }',
    '  $parts = @($match.Value.Split(\'.\') | ForEach-Object { [int]$_ })',
    '  while ($parts.Count -lt 4) { $parts += 0 }',
    '  return [version]($parts -join \'.\')',
    '}',
    '',
    'function Get-ServiceRunning {',
    '  try {',
    '    $service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue',
    '    return ($null -ne $service) -and ($service.Status -eq \'Running\')',
    '  } catch { return $false }',
    '}',
    '',
    'function Restore-Service([bool]$WasRunning) {',
    '  if (-not $WasRunning) { return $null }',
    '  $service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue',
    '  if ($null -eq $service) {',
    '    $installer = Join-Path $InstallRoot \'resources\\engine\\service\\install-service.ps1\'',
    '    if (Test-Path -LiteralPath $installer) {',
    '      Write-UpdateLog \'service-missing-reinstalling\'',
    '      try { & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer | Out-Null } catch { Write-UpdateLog (\'service-reinstall-failed: \' + $_.Exception.Message) }',
    '    }',
    '  }',
    '  for ($attempt = 0; $attempt -lt 45; $attempt++) {',
    '    $service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue',
    '    if ($null -ne $service) {',
    '      if ($service.Status -eq \'Running\') { return $true }',
    '      try { Start-Service -Name $ServiceName -ErrorAction Stop } catch {}',
    '      $service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue',
    '      if ($null -ne $service -and $service.Status -eq \'Running\') { return $true }',
    '    }',
    '    Start-Sleep -Seconds 1',
    '  }',
    '  return $false',
    '}',
    '',
    'function Test-WebHealth {',
    '  $configPath = Join-Path $DataDir \'config.json\'',
    '  if (-not (Test-Path -LiteralPath $configPath)) { return $null }',
    '  try {',
    '    $config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json',
    '    if (-not $config.webEnabled) { return $null }',
    '    $port = [int]$config.webPort',
    '    if ($port -le 0) { $port = 980 }',
    '    for ($attempt = 0; $attempt -lt 20; $attempt++) {',
    '      try {',
    '        $response = Invoke-WebRequest -Uri (\'http://127.0.0.1:\' + $port + \'/api/health\') -UseBasicParsing -TimeoutSec 2',
    '        if ($response.StatusCode -eq 200 -and ([string]$response.Content) -match \'"ok"\\s*:\\s*true\') { return $true }',
    '      } catch {}',
    '      Start-Sleep -Seconds 1',
    '    }',
    '    return $false',
    '  } catch {',
    '    Write-UpdateLog (\'web-health-check-failed: \' + $_.Exception.Message)',
    '    return $null',
    '  }',
    '}',
    '',
    'try {',
    '  $started = [ordered]@{ pid = $PID; at = (Get-Date).ToUniversalTime().ToString(\'o\'); phase = \'waiting-app\' } | ConvertTo-Json -Compress',
    '  [IO.File]::WriteAllText($HandshakePath, $started, (New-Object System.Text.UTF8Encoding($false)))',
    '} catch {}',
    'Write-UpdateLog (\'helper-start pid=\' + $PID + \' kind=\' + $Kind + \' target=\' + $Version)',
    '',
    '$deadline = (Get-Date).AddMinutes(5)',
    'while ($true) {',
    '  $process = Get-Process -Id $AppPid -ErrorAction SilentlyContinue',
    '  if ($null -eq $process) { break }',
    '  if ((Get-Date) -gt $deadline) {',
    '    Write-UpdateLog \'wait-app-timeout\'',
    '    Write-Result $false $false \'等待应用退出超时，更新未执行\' -1 \'\' $null $null',
    '    exit 1',
    '  }',
    '  Start-Sleep -Milliseconds 500',
    '}',
    'Write-UpdateLog \'app-exited\'',
    'Start-Sleep -Milliseconds 900',
    '',
    '# 测试模式：只验证“等待退出 + 结果落盘”编排，不触碰服务/安装程序。',
    'if ($DryRun) {',
    '  Write-UpdateLog \'dry-run-mode\'',
    '  if ($env:FU_UPDATE_DRY_RUN_FAIL -eq \'1\') {',
    '    Write-Result $false $false \'dry-run simulated failure\' 1603 \'\' $null $null',
    '    exit 1',
    '  }',
    '  Write-Result $true $true \'dry-run simulated success\' 0 $Version $null $null',
    '  exit 0',
    '}',
    '',
    '$wasServiceRunning = Get-ServiceRunning',
    'Write-UpdateLog (\'service-was-running=\' + $wasServiceRunning)',
    'if ($null -ne (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)) {',
    '  try { Stop-Service -Name $ServiceName -Force -ErrorAction Stop } catch { Write-UpdateLog (\'service-stop-failed: \' + $_.Exception.Message) }',
    '  for ($attempt = 0; $attempt -lt 30; $attempt++) {',
    '    $service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue',
    '    if ($null -eq $service -or $service.Status -eq \'Stopped\') { break }',
    '    Start-Sleep -Seconds 1',
    '  }',
    '  if (Get-ServiceRunning) {',
    '    Write-UpdateLog \'service-still-running\'',
    '    Write-Result $false $false \'无法停止 FileUpdateService，更新未执行\' -1 \'\' $true $null',
    '    Start-UserApp',
    '    exit 1',
    '  }',
    '}',
    'Stop-RemainingProcesses',
    'Start-Sleep -Milliseconds 700',
    '',
    '$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
    'if (-not $isAdmin) {',
    '  Write-UpdateLog \'not-elevated\'',
    '  Write-Result $false $false \'安装需要管理员权限，更新未执行\' -1 \'\' $wasServiceRunning $null',
    '  Start-UserApp',
    '  exit 1',
    '}',
    '',
    'if (-not (Test-Path -LiteralPath $Asset)) {',
    '  Write-UpdateLog \'installer-missing\'',
    '  Write-Result $false $false \'已下载的更新包不存在，更新未执行\' -1 \'\' $wasServiceRunning $null',
    '  Start-UserApp',
    '  exit 1',
    '}',
    '',
    '# 提权后必须重新校验：脚本/安装包所在目录再受保护，也不能信任提权前的结果。',
    'try {',
    '  $Size = [long](Get-Item -LiteralPath $Asset).Length',
    '  if ([long]$ExpectedSize -gt 0 -and $Size -ne [long]$ExpectedSize) { throw (\'文件大小不一致：\' + $Size + \' / \' + $ExpectedSize) }',
    '  $actualSha256 = (Get-FileHash -LiteralPath $Asset -Algorithm SHA256).Hash.ToLowerInvariant()',
    '  if ($actualSha256 -ne ([string]$ExpectedSha256).ToLowerInvariant()) { throw \'SHA-256 与清单不一致\' }',
    '  $signature = Get-AuthenticodeSignature -LiteralPath $Asset',
    '  $signerThumbprint = \'\'',
    '  if ($null -ne $signature.SignerCertificate) { $signerThumbprint = ([string]$signature.SignerCertificate.Thumbprint).Replace(\' \', \'\').ToUpperInvariant() }',
    '  if (@(\'Valid\', \'UnknownError\', \'NotTrusted\') -notcontains [string]$signature.Status) { throw (\'签名状态无效：\' + [string]$signature.Status) }',
    '  if ($signerThumbprint -eq \'\' -or $signerThumbprint -ne ([string]$ExpectedThumbprint).Replace(\' \', \'\').ToUpperInvariant()) { throw \'签名证书指纹与固定指纹不一致\' }',
    '  Write-UpdateLog (\'asset-reverified size=\' + $Size + \' sha256=\' + $actualSha256)',
    '} catch {',
    '  Write-UpdateLog (\'asset-reverify-failed: \' + $_.Exception.Message)',
    '  Write-Result $false $false (\'安装前复核失败：\' + $_.Exception.Message) -1 \'\' $wasServiceRunning $null',
    '  Start-UserApp',
    '  exit 1',
    '}',
    '',
    '$exitCode = -1',
    'try {',
    '  if ($Kind -eq \'msi\') {',
    '    $arguments = \'/i "\' + $Asset + \'" /qn /norestart /l*v "\' + $MsiLog + \'" APPLICATIONFOLDER="\' + $InstallRoot + \'"\'',
    '    Write-UpdateLog (\'msi-start \' + $arguments)',
    '    $process = Start-Process -FilePath (Join-Path $env:SystemRoot \'System32\\msiexec.exe\') -ArgumentList $arguments -Wait -PassThru -WindowStyle Hidden',
    '    $exitCode = [int]$process.ExitCode',
    '  } elseif ($Kind -eq \'nsis\') {',
    '    $arguments = \'/S /D=\' + $InstallRoot',
    '    Write-UpdateLog (\'nsis-start \' + $arguments)',
    '    $process = Start-Process -FilePath $Asset -ArgumentList $arguments -Wait -PassThru -WindowStyle Hidden',
    '    $exitCode = [int]$process.ExitCode',
    '  } else {',
    '    throw (\'unsupported install kind: \' + $Kind)',
    '  }',
    '} catch {',
    '  Write-UpdateLog (\'installer-launch-failed: \' + $_.Exception.Message)',
    '  Write-Result $false $false (\'安装程序启动失败：\' + $_.Exception.Message) -1 \'\' $wasServiceRunning $null',
    '  Start-UserApp',
    '  exit 1',
    '}',
    'Write-UpdateLog (\'installer-exit=\' + $exitCode)',
    '',
    '$installOk = @(0, 3010, 1641) -contains $exitCode',
    '$installedVersion = \'\'',
    'if (Test-Path -LiteralPath $AppExe) {',
    '  try { $installedVersion = [string](Get-Item -LiteralPath $AppExe).VersionInfo.ProductVersion } catch {}',
    '}',
    '$targetVersion = Convert-PsVersion $Version',
    '$installedVersionObject = Convert-PsVersion $installedVersion',
    '$versionOk = ($null -ne $installedVersionObject) -and ($null -ne $targetVersion) -and ($installedVersionObject -ge $targetVersion)',
    'Write-UpdateLog (\'installed-version=\' + $installedVersion + \' version-ok=\' + $versionOk)',
    '',
    'if (-not $installOk) {',
    '  Write-Result $false $false (\'安装程序返回错误码 \' + $exitCode) $exitCode $installedVersion $wasServiceRunning $null',
    '  Start-UserApp',
    '  exit 1',
    '}',
    '',
    'if (-not $versionOk) {',
    '  Write-Result $false $true (\'安装程序已结束，但安装目录中的版本未达到目标版本\') $exitCode $installedVersion $wasServiceRunning $null',
    '  Start-UserApp',
    '  exit 1',
    '}',
    '',
    '$serviceRunning = Restore-Service $wasServiceRunning',
    'Write-UpdateLog (\'service-after=\' + $serviceRunning)',
    '$webHealthy = $null',
    'if ($serviceRunning) { $webHealthy = Test-WebHealth }',
    '$ok = ($serviceRunning -ne $false)',
    '$message = \'已更新到 v\' + $Version',
    'if (@(3010, 1641) -contains $exitCode) { $message += \'（需要重启系统完成）\' }',
    'if (-not $ok) { $message = \'文件已更新，但 FileUpdateService 未能启动\' }',
    'Write-Result $ok $true $message $exitCode $installedVersion $serviceRunning $webHealthy',
    'Write-UpdateLog \'install-finished\'',
    'Start-UserApp',
    'if ($ok) { exit 0 } else { exit 1 }',
    ''
  );
  return lines.join('\r\n');
}

async function waitForJsonFile(filePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = await fsp.readFile(filePath, 'utf8');
      return JSON.parse(stripBom(raw));
    } catch {
      await delay(250);
    }
  }
  return null;
}

function launchElevatedHelper(helperPath, handshakePath) {
  void handshakePath;
  return new Promise((resolve) => {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      `$helper = ${powerShellQuote(helperPath)}`,
      '$arguments = \'-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "\' + $helper + \'"\'',
      "$process = Start-Process -FilePath 'powershell.exe' -ArgumentList $arguments -Verb RunAs -PassThru",
      'if ($null -ne $process) { [Console]::Out.Write([string]$process.Id) }',
    ].join('\n');
    execFile('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-Command', script,
    ], {
      windowsHide: true,
      timeout: 120000,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || stdout || error.message || '').trim();
        const cancelled = /cancel|1223|取消/i.test(detail) || error.code === 1223;
        resolve({
          ok: false,
          cancelled,
          error: cancelled ? '已取消管理员授权，更新未安装' : `无法启动安装助手：${detail}`,
        });
        return;
      }
      const pid = Number(String(stdout || '').trim().split(/\s+/).pop()) || 0;
      resolve({ ok: true, pid });
    });
  });
}

// ============================================================================
// 提权助手目录：脚本不能放在 BUILTIN\Users 可写的 <DATA_DIR>/updates
// ============================================================================

let cachedUserSid = '';

async function currentUserSid() {
  if (cachedUserSid) return cachedUserSid;
  if (process.platform !== 'win32') return '';
  const result = await runCollect('whoami.exe', ['/user', '/fo', 'csv', '/nh'], 10000);
  const match = String(result.stdout || '').match(/"(S-1-[0-9-]+)"/);
  if (match) cachedUserSid = match[1];
  return cachedUserSid;
}

/**
 * 把目录 ACL 收紧为 SYSTEM / Administrators / 当前用户（Modify）。
 * 威胁模型是“同一台机器上的其他本地用户”在更新窗口替换助手脚本；
 * 同一用户自己的进程不属于该边界。
 */
async function hardenDirectoryAcl(dir) {
  if (process.platform !== 'win32') return false;
  let info;
  try { info = await fsp.lstat(dir); } catch { return false; }
  if (!info.isDirectory() || info.isSymbolicLink()) return false;
  const sid = await currentUserSid();
  const grants = [
    '*S-1-5-18:(OI)(CI)F',
    '*S-1-5-32-544:(OI)(CI)F',
  ];
  if (sid) grants.push(`*${sid}:(OI)(CI)M`);
  const result = await runCollect('icacls.exe', [dir, '/inheritance:r', '/grant:r', ...grants, '/Q'], 20000);
  return result.code === 0;
}

function defaultHelperDir() {
  const base = process.env.ProgramData || process.env.ALLUSERSPROFILE
    || (process.platform === 'win32' ? 'C:\\ProgramData' : os.tmpdir());
  return path.join(base, 'FileUpdate', 'updates');
}

function fallbackHelperDir() {
  return path.join(os.tmpdir(), 'FileUpdate', 'updates');
}

/**
 * 优先 %ProgramData%\FileUpdate\updates（收紧 ACL），失败时退回当前用户私有临时目录。
 * 绝不回退到数据目录（便携版/安装态数据目录都可能被普通用户改写）。
 */
async function prepareHelperDirectory(preferred = defaultHelperDir(), { log = null } = {}) {
  for (const candidate of [preferred, fallbackHelperDir()]) {
    try {
      const parent = path.dirname(candidate);
      await fsp.mkdir(candidate, { recursive: true });
      const parentInfo = await fsp.lstat(parent);
      if (parentInfo.isSymbolicLink()) throw new Error('助手目录父路径是重解析点');
      const parentHardened = await hardenDirectoryAcl(parent);
      const hardened = await hardenDirectoryAcl(candidate);
      if (!parentHardened || !hardened) throw new Error('无法收紧助手目录 ACL');
      if (log) {
        try { log({ event: 'helper-dir-ready', dir: candidate, fallback: candidate !== preferred }); } catch { /* ignore */ }
      }
      return { dir: candidate, hardened: true, fallback: candidate !== preferred };
    } catch (error) {
      if (log) {
        try { log({ event: 'helper-dir-rejected', dir: candidate, error: String(error.message || error) }); } catch { /* ignore */ }
      }
    }
  }
  throw new Error('无法创建仅管理员/当前用户可写的安装助手目录，已中止安装');
}

// ============================================================================
// 文件夹便携版：ZIP 安全解析 / 解压（不依赖第三方库，支持 store + deflate）
// ============================================================================

function decodeZipName(rawName, flags) {
  const asUtf8 = rawName.toString('utf8');
  if (flags & 0x800) return asUtf8;
  if (Buffer.from(asUtf8, 'utf8').equals(rawName)) return asUtf8;
  return rawName.toString('latin1');
}

async function readZipEntries(handle) {
  const stat = await handle.stat();
  if (stat.size < 22) throw new Error('不是有效的 ZIP 文件');
  const tailSize = Math.min(stat.size, 1024 * 1024);
  const tail = Buffer.alloc(tailSize);
  await handle.read(tail, 0, tailSize, stat.size - tailSize);
  let eocd = -1;
  for (let index = tail.length - 22; index >= 0; index -= 1) {
    if (tail.readUInt32LE(index) === ZIP_EOCD_SIGNATURE
      && index + 22 + tail.readUInt16LE(index + 20) <= tail.length) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP 文件（缺少中央目录结束标记）');
  const entryCount = tail.readUInt16LE(eocd + 10);
  const directorySize = tail.readUInt32LE(eocd + 12);
  const directoryOffset = tail.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new Error('不支持 ZIP64 格式的更新包');
  }
  if (entryCount > MAX_ZIP_ENTRIES) throw new Error('更新包内文件数量异常');
  if (directoryOffset + directorySize > stat.size) throw new Error('ZIP 中央目录越界');
  const directory = Buffer.alloc(directorySize);
  await handle.read(directory, 0, directorySize, directoryOffset);
  const entries = [];
  let offset = 0;
  while (offset + 46 <= directory.length && directory.readUInt32LE(offset) === ZIP_CENTRAL_SIGNATURE) {
    const flags = directory.readUInt16LE(offset + 8);
    const method = directory.readUInt16LE(offset + 10);
    const compressedSize = directory.readUInt32LE(offset + 20);
    const uncompressedSize = directory.readUInt32LE(offset + 24);
    const nameLength = directory.readUInt16LE(offset + 28);
    const extraLength = directory.readUInt16LE(offset + 30);
    const commentLength = directory.readUInt16LE(offset + 32);
    const localOffset = directory.readUInt32LE(offset + 42);
    if (localOffset === 0xffffffff || compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new Error('不支持 ZIP64 格式的更新包');
    }
    const name = decodeZipName(directory.subarray(offset + 46, offset + 46 + nameLength), flags);
    entries.push({ name, flags, method, compressedSize, uncompressedSize, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  if (entries.length !== entryCount) {
    throw new Error(`ZIP 目录项数量不一致（${entries.length}/${entryCount}）`);
  }
  return entries;
}

function safeZipEntryPath(root, name) {
  const normalized = String(name || '').replace(/\\/g, '/');
  if (!normalized || normalized.includes('\0')) throw new Error('ZIP 内存在非法文件名');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`ZIP 内存在绝对路径：${normalized}`);
  }
  const segments = normalized.split('/').filter((part) => part && part !== '.');
  if (segments.some((part) => part === '..')) throw new Error(`ZIP 内存在目录穿越：${normalized}`);
  const target = path.resolve(root, ...segments);
  const rootResolved = path.resolve(root);
  if (target !== rootResolved && !target.startsWith(`${rootResolved}${path.sep}`)) {
    throw new Error(`ZIP 内路径越界：${normalized}`);
  }
  return target;
}

async function extractZipEntry(zipPath, handle, entry, targetPath) {
  const header = Buffer.alloc(30);
  await handle.read(header, 0, 30, entry.localOffset);
  if (header.readUInt32LE(0) !== ZIP_LOCAL_SIGNATURE) throw new Error('ZIP 本地文件头损坏');
  const nameLength = header.readUInt16LE(26);
  const extraLength = header.readUInt16LE(28);
  const dataStart = entry.localOffset + 30 + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize - 1;
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  if (entry.compressedSize === 0) {
    await fsp.writeFile(targetPath, Buffer.alloc(0));
    return 0;
  }
  let written = 0;
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      written += chunk.length;
      if (written > MAX_ZIP_ENTRY_BYTES) {
        callback(new Error(`ZIP 条目解压后过大：${entry.name}`));
        return;
      }
      callback(null, chunk);
    },
  });
  // 每个条目单独打开只读流（FileHandle.createReadStream 会累积 close 监听，
  // 88 个条目就会触发 MaxListenersExceededWarning，因此这里按路径打开）。
  const source = fs.createReadStream(zipPath, { start: dataStart, end: dataEnd });
  const destination = fs.createWriteStream(targetPath, { flags: 'wx' });
  try {
    if (entry.method === 0) {
      await pipeline(source, counter, destination);
    } else if (entry.method === 8) {
      await pipeline(source, zlib.createInflateRaw(), counter, destination);
    } else {
      throw new Error(`不支持 ZIP 压缩方式 ${entry.method}（${entry.name}）`);
    }
  } catch (error) {
    try { source.destroy(); } catch { /* ignore */ }
    try { destination.destroy(); } catch { /* ignore */ }
    try { await fsp.unlink(targetPath); } catch { /* ignore */ }
    throw error;
  }
  if (written !== entry.uncompressedSize) {
    throw new Error(`ZIP 条目大小不一致（${entry.name}: ${written}/${entry.uncompressedSize}）`);
  }
  return written;
}

/**
 * 安全解压：拒绝绝对路径/.. 穿越/ZIP64/超限条目，跳过 preserveTopLevel 指定的顶层目录
 * （文件夹便携更新必须保留 FileUpdate-Data）。
 */
async function extractZipSafely(zipPath, destDir, { preserveTopLevel = [] } = {}) {
  await fsp.mkdir(destDir, { recursive: true });
  const handle = await fsp.open(zipPath, 'r');
  let extracted = 0;
  let skipped = 0;
  let totalBytes = 0;
  try {
    const entries = await readZipEntries(handle);
    let plannedTotal = 0;
    for (const entry of entries) {
      if (entry.uncompressedSize > MAX_ZIP_ENTRY_BYTES) throw new Error(`ZIP 条目过大：${entry.name}`);
      plannedTotal += entry.uncompressedSize;
    }
    if (plannedTotal > MAX_ZIP_TOTAL_BYTES) throw new Error('ZIP 解压后总大小超出限制');
    const preserved = preserveTopLevel.map((name) => String(name).toLowerCase());
    for (const entry of entries) {
      const normalized = String(entry.name || '').replace(/\\/g, '/');
      const trimmed = normalized.replace(/\/+$/, '');
      if (!trimmed) continue;
      const top = trimmed.split('/')[0].toLowerCase();
      if (preserved.includes(top)) {
        skipped += 1;
        continue;
      }
      const target = safeZipEntryPath(destDir, entry.name);
      if (/\/$/.test(normalized)) {
        await fsp.mkdir(target, { recursive: true });
        continue;
      }
      const bytes = await extractZipEntry(zipPath, handle, entry, target);
      totalBytes += bytes;
      if (totalBytes > MAX_ZIP_TOTAL_BYTES) throw new Error('ZIP 解压后总大小超出限制');
      extracted += 1;
    }
  } finally {
    try { await handle.close(); } catch { /* ignore */ }
  }
  return { extracted, skipped, totalBytes };
}

async function findRootFile(dir, filename) {
  let names = [];
  try { names = await fsp.readdir(dir); } catch { return ''; }
  const target = String(filename).toLowerCase();
  const match = names.find((name) => name.toLowerCase() === target);
  return match ? path.join(dir, match) : '';
}

function resultStatus(result) {
  return {
    ok: Boolean(result && result.ok),
    installed: Boolean(result && result.installed),
    dryRun: Boolean(result && result.dryRun),
    fromVersion: String((result && result.fromVersion) || ''),
    targetVersion: String((result && result.targetVersion) || ''),
    installedVersion: String((result && result.installedVersion) || ''),
    kind: String((result && result.kind) || ''),
    exitCode: Number(result && result.exitCode) || 0,
    serviceRunning: result ? result.serviceRunning : null,
    webHealthy: result ? result.webHealthy : null,
    message: String((result && result.message) || ''),
    at: String((result && result.at) || ''),
    installerPath: String((result && result.installerPath) || ''),
    sha256: String((result && result.sha256) || ''),
    size: Number(result && result.size) || 0,
    logPath: String((result && result.logPath) || ''),
    msiLog: String((result && result.msiLog) || ''),
    acknowledged: Boolean(result && result.acknowledged),
  };
}

class UpdateManager {
  constructor({
    app,
    dataDir,
    installRoot,
    portable = false,
    allowInsecureHttp = false,
    log = null,
    detectKind = detectInstallKind,
    verifySignature = verifyAuthenticode,
    launchHelper = launchElevatedHelper,
    prepareHelper = prepareHelperDirectory,
  } = {}) {
    this.app = app;
    this.dataDir = dataDir;
    this.installRoot = installRoot;
    this.portable = Boolean(portable);
    this.allowInsecureHttp = Boolean(allowInsecureHttp);
    this.detectKind = typeof detectKind === 'function' ? detectKind : detectInstallKind;
    this.logSink = typeof log === 'function' ? log : null;
    this._verifySignature = typeof verifySignature === 'function' ? verifySignature : verifyAuthenticode;
    this._launchHelper = typeof launchHelper === 'function' ? launchHelper : launchElevatedHelper;
    this._prepareHelper = typeof prepareHelper === 'function' ? prepareHelper : prepareHelperDirectory;
    this.updatesDir = path.join(dataDir, 'updates');
    this.resultPath = path.join(this.updatesDir, 'last-update.json');
    this.pendingPath = path.join(this.updatesDir, 'pending-update.json');
    this._busy = false;
    this._abort = null;
    this._lastProgressAt = 0;
    this._lastResult = null;
    this._installWaitingExit = false;
    this._installStartedAt = 0;
    this._listeners = new Set();
    this._state = {
      ok: true,
      phase: 'idle',
      busy: false,
      current: normalizeVersion(app && app.getVersion ? app.getVersion() : '') || '',
      latest: '',
      hasUpdate: false,
      minVersion: '',
      minVersionError: '',
      kind: this.portable ? 'portable' : 'unknown',
      kindLabel: KIND_LABEL[this.portable ? 'portable' : 'unknown'],
      notes: '',
      publishedAt: '',
      pageUrl: UPDATE_PAGE,
      asset: null,
      canDownload: false,
      canAutoInstall: false,
      manualOnly: false,
      assetError: '',
      thumbprintError: '',
      progress: { received: 0, total: 0, percent: 0, bytesPerSecond: 0 },
      verification: null,
      installerPath: '',
      stagedDir: '',
      verified: false,
      requiresAdmin: false,
      error: '',
      warning: '',
      message: '',
      helperPid: 0,
      helperPath: '',
      logPath: '',
      updatedAt: Date.now(),
    };
    this._emitTimer = null;
  }

  onStatus(callback) {
    this._listeners.add(callback);
    return () => this._listeners.delete(callback);
  }

  setDataDir(dataDir) {
    if (!dataDir || !path.isAbsolute(dataDir)) return;
    this.dataDir = dataDir;
    this.updatesDir = path.join(dataDir, 'updates');
    this.resultPath = path.join(this.updatesDir, 'last-update.json');
    this.pendingPath = path.join(this.updatesDir, 'pending-update.json');
    this._lastResult = null;
    this._state = { ...this._state, stagedDir: '', installerPath: '' };
  }

  _log(payload) {
    if (this.logSink) {
      try { this.logSink(payload); } catch { /* ignore */ }
    }
  }

  _setState(patch, { emit = true } = {}) {
    this._state = { ...this._state, ...patch, updatedAt: Date.now(), busy: this._busy };
    if (emit) this._emitStatus();
  }

  _emitStatus() {
    if (this._emitTimer) return;
    this._emitTimer = setTimeout(() => {
      this._emitTimer = null;
      const snapshot = this.getStatus();
      for (const listener of this._listeners) {
        try { listener(snapshot); } catch { /* ignore */ }
      }
    }, 60);
  }

  _setProgress(received, total, startedAt) {
    const now = Date.now();
    const percent = total > 0 ? Math.max(0, Math.min(100, (received / total) * 100)) : 0;
    const elapsed = Math.max(0.25, (now - startedAt) / 1000);
    const speed = received > 0 ? received / elapsed : 0;
    const emit = received >= total || now - this._lastProgressAt > 180;
    if (!emit) return;
    this._lastProgressAt = now;
    this._setState({
      progress: {
        received,
        total,
        percent: Number(percent.toFixed(2)),
        bytesPerSecond: Math.round(speed),
      },
    });
  }

  getStatus() {
    const state = this._state;
    return {
      ok: state.ok !== false,
      phase: state.phase,
      busy: Boolean(this._busy),
      current: state.current,
      latest: state.latest,
      hasUpdate: Boolean(state.hasUpdate),
      minVersion: state.minVersion,
      minVersionError: state.minVersionError,
      kind: state.kind,
      kindLabel: state.kindLabel,
      notes: state.notes,
      publishedAt: state.publishedAt,
      pageUrl: state.pageUrl,
      asset: state.asset ? {
        kind: state.asset.kind,
        filename: state.asset.filename,
        size: state.asset.size,
        sha256: state.asset.sha256,
      } : null,
      canDownload: Boolean(state.canDownload),
      canAutoInstall: Boolean(state.canAutoInstall),
      manualOnly: Boolean(state.manualOnly),
      assetError: state.assetError,
      thumbprintError: state.thumbprintError,
      progress: { ...state.progress },
      verification: state.verification ? { ...state.verification } : null,
      installerPath: state.installerPath,
      stagedDir: state.stagedDir,
      verified: Boolean(state.verified),
      requiresAdmin: Boolean(state.requiresAdmin),
      error: state.error,
      warning: state.warning,
      message: state.message,
      helperPid: state.helperPid,
      helperPath: state.helperPath,
      logPath: state.logPath,
      updatesDir: this.updatesDir,
      installRoot: this.installRoot,
      lastResult: this.readLastResult(),
      updatedAt: state.updatedAt,
    };
  }

  async check() {
    const waiting = this._installWaitError();
    if (waiting) return { ...this.getStatus(), ok: false, error: waiting };
    if (this._busy) {
      return { ...this.getStatus(), ok: false, error: '已有更新任务在进行中' };
    }
    this._busy = true;
    this._setState({
      phase: 'checking',
      error: '',
      warning: '',
      message: '正在检查更新…',
      progress: { received: 0, total: 0, percent: 0, bytesPerSecond: 0 },
      verification: null,
      verified: false,
      installerPath: '',
      stagedDir: '',
      helperPid: 0,
    });
    const current = normalizeVersion(this.app.getVersion()) || this.app.getVersion();
    try {
      let kind = this.portable ? 'portable' : 'unknown';
      try {
        kind = await this.detectKind({
          app: this.app,
          installRoot: this.installRoot,
          portable: this.portable,
        });
      } catch (error) {
        this._log({ event: 'kind-detect-error', error: String(error.message || error) });
      }

      let parsed = null;
      let source = 'manifest';
      let manifestError = null;
      try {
        const manifest = await fetchJson(UPDATE_MANIFEST_URL, {
          allowInsecureHttp: this.allowInsecureHttp,
          timeoutMs: CHECK_TIMEOUT_MS,
        });
        parsed = parseManifest(manifest, kind, {
          allowInsecureHttp: this.allowInsecureHttp,
          currentVersion: current,
        });
      } catch (error) {
        manifestError = error;
        try {
          const release = await fetchJson(UPDATE_API, {
            allowInsecureHttp: this.allowInsecureHttp,
            timeoutMs: CHECK_TIMEOUT_MS,
          });
          parsed = parseReleaseApi(release, kind, { allowInsecureHttp: this.allowInsecureHttp });
          source = 'api';
        } catch (apiError) {
          this._busy = false;
          const message = `检查更新失败：${manifestError.message || manifestError}`;
          this._setState({
            ok: false,
            phase: 'idle',
            kind,
            kindLabel: KIND_LABEL[kind] || kind,
            error: message,
            message: '',
          });
          this._log({
            event: 'check-error',
            current,
            kind,
            error: message,
            apiError: String(apiError.message || apiError),
          });
          return { ...this.getStatus(), ok: false, error: message };
        }
      }

      const hasUpdate = compareVersions(parsed.version, current) > 0;
      const manualOnly = !parsed.canDownload;
      const warning = parsed.thumbprintError || parsed.minVersionError || '';
      this._busy = false;
      this._state = {
        ...this._state,
        ok: true,
        phase: hasUpdate ? 'available' : 'idle',
        busy: false,
        current,
        latest: parsed.version,
        hasUpdate,
        minVersion: parsed.minVersion || '',
        minVersionError: parsed.minVersionError || '',
        kind,
        kindLabel: KIND_LABEL[kind] || kind,
        notes: parsed.notes,
        publishedAt: parsed.publishedAt,
        pageUrl: parsed.pageUrl,
        asset: parsed.asset,
        canDownload: parsed.canDownload,
        canAutoInstall: parsed.canAutoInstall,
        manualOnly,
        assetError: parsed.assetError,
        thumbprintError: parsed.thumbprintError,
        requiresAdmin: kind === 'msi' || kind === 'nsis',
        error: '',
        warning,
        message: hasUpdate
          ? (manualOnly
            ? (parsed.minVersionError ? '当前版本过低，请手动下载完整安装包' : '发现新版本，请手动下载安装包')
            : '发现新版本')
          : `已是最新版本 v${current}`,
        progress: { received: 0, total: 0, percent: 0, bytesPerSecond: 0 },
        verification: null,
        installerPath: '',
        stagedDir: '',
        verified: false,
        helperPid: 0,
        updatedAt: Date.now(),
      };
      this._log({
        event: source === 'api' ? 'api-check' : 'manifest-check',
        current,
        latest: parsed.version,
        kind,
        hasUpdate,
        canDownload: parsed.canDownload,
        canAutoInstall: parsed.canAutoInstall,
        assetError: parsed.assetError,
        minVersion: parsed.minVersion,
        minVersionError: parsed.minVersionError,
      });
      this._emitStatus();
      return this.getStatus();
    } catch (error) {
      this._busy = false;
      const message = String(error.message || error);
      this._setState({ ok: false, phase: 'idle', error: message, message: '' });
      this._log({ event: 'check-error', current, error: message });
      return { ...this.getStatus(), ok: false, error: message };
    }
  }

  async _downloadTo(asset, targetPath) {
    const partPath = `${targetPath}.part`;
    try { await fsp.unlink(partPath); } catch { /* ignore */ }
    const { response } = await openResponse(asset.url, {
      allowInsecureHttp: this.allowInsecureHttp,
      timeoutMs: DOWNLOAD_IDLE_TIMEOUT_MS,
      headers: { Accept: 'application/octet-stream' },
    });
    const contentLength = Number(response.headers['content-length']) || 0;
    if (contentLength > 0 && contentLength !== asset.size) {
      response.destroy();
      throw new Error(`服务端文件大小（${contentLength}）与清单（${asset.size}）不一致`);
    }
    const stream = fs.createWriteStream(partPath, { flags: 'w' });
    const hash = crypto.createHash('sha256');
    let received = 0;
    const startedAt = Date.now();
    this._abort = { aborted: false, response, stream, partPath };
    try {
      for await (const chunk of response) {
        if (!this._abort || this._abort.aborted) throw new Error('下载已取消');
        received += chunk.length;
        if (received > asset.size + 1024) throw new Error('下载数据超过清单声明的大小');
        hash.update(chunk);
        if (!stream.write(chunk)) await once(stream, 'drain');
        this._setProgress(received, asset.size, startedAt);
      }
      stream.end();
      await once(stream, 'finish');
      if (received !== asset.size) {
        throw new Error(`下载不完整：收到 ${received} 字节，应为 ${asset.size} 字节`);
      }
      const actualSha256 = hash.digest('hex');
      if (!safeEqualHex(actualSha256, asset.sha256)) {
        throw new Error('SHA-256 校验失败，更新包可能已损坏或被篡改');
      }
      await fsp.rename(partPath, targetPath);
      return { sha256: actualSha256, size: received };
    } catch (error) {
      try { stream.destroy(); } catch { /* ignore */ }
      try { response.destroy(); } catch { /* ignore */ }
      try { await fsp.unlink(partPath); } catch { /* ignore */ }
      throw error;
    }
  }

  async _isExistingValid(targetPath, asset) {
    try {
      const stat = await fsp.stat(targetPath);
      if (stat.size !== asset.size) return { ok: false };
      const sha256 = await sha256File(targetPath);
      return { ok: safeEqualHex(sha256, asset.sha256) };
    } catch {
      return { ok: false };
    }
  }

  async download() {
    const waiting = this._installWaitError();
    if (waiting) return { ...this.getStatus(), ok: false, error: waiting };
    const asset = this._state.asset;
    if (this._busy) {
      return { ...this.getStatus(), ok: false, error: '已有更新任务在进行中' };
    }
    if (!asset) {
      const error = this._state.assetError || '没有可下载的更新包';
      return { ...this.getStatus(), ok: false, error };
    }
    if (!this._state.canDownload) {
      const error = this._state.thumbprintError || this._state.minVersionError
        || this._state.assetError || '更新清单未通过校验';
      return { ...this.getStatus(), ok: false, error };
    }
    this._busy = true;
    this._setState({
      phase: 'downloading',
      error: '',
      warning: '',
      message: '正在下载更新包…',
      progress: { received: 0, total: asset.size, percent: 0, bytesPerSecond: 0 },
      verification: null,
      verified: false,
      installerPath: '',
      stagedDir: '',
    });
    this._log({ event: 'download-start', version: this._state.latest, kind: asset.kind, size: asset.size });
    try {
      await fsp.mkdir(this.updatesDir, { recursive: true });
      const targetPath = path.join(this.updatesDir, asset.filename);
      const existing = await this._isExistingValid(targetPath, asset);
      if (existing.ok) {
        this._log({ event: 'download-reuse', path: targetPath });
        this._setState({
          phase: 'verifying',
          message: '已存在校验通过的更新包，正在校验数字签名…',
          progress: { received: asset.size, total: asset.size, percent: 100, bytesPerSecond: 0 },
        });
      } else {
        await this._downloadTo(asset, targetPath);
      }

      const stat = await fsp.stat(targetPath);
      if (stat.size !== asset.size) throw new Error('更新包大小校验失败');
      const sha256 = await sha256File(targetPath);
      if (!safeEqualHex(sha256, asset.sha256)) throw new Error('SHA-256 校验失败');

      this._setState({
        phase: 'verifying',
        message: 'SHA-256 校验通过，正在校验代码签名…',
        progress: { received: asset.size, total: asset.size, percent: 100, bytesPerSecond: 0 },
      });
      this._log({ event: 'sha256-ok', path: targetPath, sha256 });

      let signature = null;
      let stagedDir = '';
      let stagedInfo = null;
      if (asset.kind === 'portableFolder') {
        // 文件夹便携 zip 本身没有 Authenticode：必须校验 zip 的 SHA-256，
        // 并校验包内 FileUpdate.exe 的固定证书指纹，再安全解压到暂存目录。
        this._setState({
          phase: 'verifying',
          message: 'SHA-256 校验通过，正在校验文件夹便携包内的程序签名…',
          progress: { received: asset.size, total: asset.size, percent: 100, bytesPerSecond: 0 },
        });
        stagedInfo = await this._stagePortableFolder(targetPath, this._state.latest);
        signature = stagedInfo.signature;
        stagedDir = stagedInfo.stagedDir;
      } else {
        const signatureInfo = await this._verifySignature(targetPath);
        signature = evaluateSignature(signatureInfo);
      }
      this._log({
        event: 'signature-check',
        path: targetPath,
        kind: asset.kind,
        status: signature.status,
        thumbprint: signature.thumbprint,
        trusted: signature.trusted,
        ok: signature.ok,
        stagedDir,
      });
      if (!signature.ok) throw new Error(`代码签名校验失败：${signature.reason}`);

      const supportsInstall = asset.kind === 'msi' || asset.kind === 'nsis';
      this._busy = false;
      this._state = {
        ...this._state,
        ok: true,
        phase: stagedDir ? 'staged' : 'ready',
        busy: false,
        installerPath: targetPath,
        stagedDir,
        verified: true,
        canAutoInstall: supportsInstall,
        verification: {
          sha256,
          size: stat.size,
          signatureStatus: signature.status,
          signatureMessage: signature.statusMessage,
          signerThumbprint: signature.thumbprint,
          signerSubject: signature.subject,
          trusted: signature.trusted,
          warning: signature.warning || '',
          container: asset.kind === 'portableFolder' ? 'zip' : 'file',
          containerSignatureStatus: stagedInfo ? stagedInfo.zipSignature.status : signature.status,
          embeddedSignerThumbprint: stagedInfo ? stagedInfo.embeddedSignature.thumbprint : '',
          staged: Boolean(stagedDir),
        },
        warning: signature.warning || '',
        error: '',
        message: supportsInstall
          ? '更新包已下载并通过 SHA-256 / 代码签名校验'
          : (stagedDir
            ? '更新包已校验并解压到暂存目录；请按提示退出应用后手动替换'
            : '更新包已验证；便携版不会自动替换正在运行的程序'),
        progress: { received: stat.size, total: stat.size, percent: 100, bytesPerSecond: 0 },
        updatedAt: Date.now(),
      };
      this._log({ event: 'download-ready', path: targetPath, version: this._state.latest });
      this._emitStatus();
      return this.getStatus();
    } catch (error) {
      const cancelled = Boolean(this._abort && this._abort.aborted);
      this._busy = false;
      this._state = {
        ...this._state,
        ok: false,
        phase: cancelled ? 'available' : 'error',
        busy: false,
        error: cancelled ? '' : `下载失败：${error.message || error}`,
        warning: cancelled ? '已取消下载' : '',
        message: cancelled ? '已取消下载' : '',
        progress: { received: 0, total: asset.size, percent: 0, bytesPerSecond: 0 },
        updatedAt: Date.now(),
      };
      this._log({ event: 'download-error', version: this._state.latest, error: String(error.message || error), cancelled });
      this._emitStatus();
      return { ...this.getStatus(), ok: false, cancelled, error: String(error.message || error) };
    } finally {
      this._busy = false;
      this._abort = null;
    }
  }

  /**
   * 校验并暂存文件夹便携包：
   *  - zip 的 SHA-256 已由 download() 校验；
   *  - zip 若带 Authenticode 且固定指纹匹配，直接接受；
   *  - 否则必须校验包内根目录 FileUpdate.exe 的 Authenticode 固定指纹；
   *  - 安全解压到 <DATA_DIR>/updates/portable-<version>-<stamp>，跳过 FileUpdate-Data；
   *  - 绝不写入安装目录，也绝不替换正在运行的 exe（只给出显式替换说明）。
   */
  async _stagePortableFolder(assetPath, latestVersion) {
    const stamp = `${Date.now()}-${process.pid}`;
    const version = normalizeVersion(latestVersion) || 'update';
    const stagedDir = path.join(this.updatesDir, `portable-${version}-${stamp}`);
    let extraction;
    try {
      extraction = await extractZipSafely(assetPath, stagedDir, { preserveTopLevel: ['FileUpdate-Data'] });
    } catch (error) {
      try { await fsp.rm(stagedDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw new Error(`文件夹便携包解压失败：${error.message || error}`);
    }
    try {
      const embeddedPath = await findRootFile(stagedDir, 'FileUpdate.exe');
      if (!embeddedPath) throw new Error('文件夹便携包根目录缺少 FileUpdate.exe');
      let embeddedSignature = {
        ok: false, status: '', reason: '未校验', thumbprint: '', productVersion: '',
      };
      let embeddedError = null;
      try {
        embeddedSignature = evaluateSignature(await this._verifySignature(embeddedPath));
      } catch (error) {
        embeddedError = error;
      }
      // 正常发布的文件夹便携 zip 没有 Authenticode，真正绑定内容是包内
      // FileUpdate.exe 的固定指纹。只有包内签名不可用时才去探测 zip 自身的签名，
      // 避免对大 zip 额外做一次 30–60s 的签名计算。
      let zipSignature = {
        ok: false, status: 'NotChecked', reason: '未检查（以包内程序签名为准）', thumbprint: '',
      };
      if (!embeddedSignature.ok) {
        try {
          zipSignature = evaluateSignature(await this._verifySignature(assetPath));
        } catch (error) {
          if (embeddedError) throw embeddedError;
          throw error;
        }
      }
      if (!zipSignature.ok && !embeddedSignature.ok) {
        throw new Error(`压缩包与包内 FileUpdate.exe 均未通过签名校验：${embeddedSignature.reason}`);
      }
      const effective = embeddedSignature.ok ? embeddedSignature : zipSignature;
      const embeddedVersion = normalizeVersion(embeddedSignature.productVersion);
      if (embeddedVersion && normalizeVersion(latestVersion)
        && compareVersions(embeddedVersion, latestVersion) < 0) {
        throw new Error(`文件夹便携包内 FileUpdate.exe 版本 ${embeddedVersion} 低于清单版本 ${normalizeVersion(latestVersion)}`);
      }
      this._log({
        event: 'portable-folder-staged',
        stagedDir,
        extracted: extraction.extracted,
        skipped: extraction.skipped,
        totalBytes: extraction.totalBytes,
        zipSignature: zipSignature.status,
        embeddedSignature: embeddedSignature.status,
        embeddedThumbprint: embeddedSignature.thumbprint,
      });
      return { stagedDir, zipSignature, embeddedSignature, signature: effective, extraction };
    } catch (error) {
      try { await fsp.rm(stagedDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw error;
    }
  }

  async cancelDownload() {
    if (!this._busy || !this._abort) {
      return { ...this.getStatus(), ok: true, message: '当前没有正在下载的更新包' };
    }
    this._abort.aborted = true;
    try { this._abort.response.destroy(new Error('已取消下载')); } catch { /* ignore */ }
    try { this._abort.stream.destroy(); } catch { /* ignore */ }
    this._log({ event: 'download-cancel-requested' });
    return { ...this.getStatus(), ok: true, message: '正在取消下载…' };
  }

  readLastResult() {
    if (this._lastResult) return this._lastResult;
    try {
      const raw = fs.readFileSync(this.resultPath, 'utf8');
      this._lastResult = resultStatus(JSON.parse(stripBom(raw)));
      return this._lastResult;
    } catch {
      return null;
    }
  }

  _writeLastResult(result) {
    try {
      fs.mkdirSync(this.updatesDir, { recursive: true });
      fs.writeFileSync(this.resultPath, JSON.stringify(result, null, 2), 'utf8');
      this._lastResult = resultStatus(result);
    } catch { /* ignore */ }
  }

  /**
   * 启动后调用一次：返回上次更新的结果并标记已提示，避免每次启动重复弹窗。
   */
  consumeResult() {
    const result = this.readLastResult();
    if (!result || result.acknowledged) return null;
    this._writeLastResult({ ...result, acknowledged: true });
    return result;
  }

  /**
   * 应用退出后助手没有留下结果、且 pending 标记已过期时，返回 pending 内容。
   */
  takeStalePending() {
    try {
      const stat = fs.statSync(this.pendingPath);
      if (Date.now() - stat.mtimeMs < 20 * 60 * 1000) return null;
      const raw = fs.readFileSync(this.pendingPath, 'utf8');
      fs.renameSync(this.pendingPath, `${this.pendingPath}.stale-${Date.now()}`);
      return JSON.parse(stripBom(raw));
    } catch {
      return null;
    }
  }

  /**
   * 安装成功后助手会等待应用退出。如果应用因故没有退出（例如退出被阻塞），
   * 不能让 _busy 永久卡死检查/下载；超过等待阈值后恢复可操作状态并清理 pending。
   */
  _releaseStalledInstallWait() {
    if (!this._installWaitingExit) return false;
    if (Date.now() - this._installStartedAt < 6 * 60 * 1000) return false;
    this._installWaitingExit = false;
    this._installStartedAt = 0;
    try { fs.unlinkSync(this.pendingPath); } catch { /* ignore */ }
    this._log({ event: 'install-wait-stalled-released' });
    this._state = {
      ...this._state,
      phase: 'ready',
      busy: false,
      warning: '安装助手等待超时，已恢复可操作状态；如未完成安装请重试',
      updatedAt: Date.now(),
    };
    this._emitStatus();
    return true;
  }

  _installWaitError() {
    if (!this._installWaitingExit) return '';
    if (this._releaseStalledInstallWait()) return '';
    return '安装助手正在等待应用退出，请稍候';
  }

  _clearPending(reason) {
    try { fs.unlinkSync(this.pendingPath); } catch { /* ignore */ }
    this._log({ event: 'pending-cleared', reason });
  }

  async install() {
    const waiting = this._installWaitError();
    if (waiting) return { ...this.getStatus(), ok: false, error: waiting };
    if (this._busy) {
      return { ...this.getStatus(), ok: false, error: '已有更新任务在进行中' };
    }
    const asset = this._state.asset;
    if (!this._state.installerPath || !this._state.verified || !asset) {
      return { ...this.getStatus(), ok: false, error: '更新包尚未下载并验证' };
    }
    if (asset.kind !== 'msi' && asset.kind !== 'nsis') {
      return { ...this.getStatus(), ok: false, error: '当前安装类型不支持自动安装' };
    }
    if (!this.app || this.app.isPackaged !== true) {
      return { ...this.getStatus(), ok: false, error: '开发模式下不执行自动安装，请在安装版中验证' };
    }
    const targetVersion = normalizeVersion(this._state.latest);
    const currentVersion = normalizeVersion(this._state.current || (this.app.getVersion && this.app.getVersion()));
    if (!targetVersion || !currentVersion || compareVersions(targetVersion, currentVersion) <= 0) {
      return {
        ...this.getStatus(),
        ok: false,
        error: `目标版本 v${targetVersion || '?'} 不高于当前版本 v${currentVersion || '?'}，已拒绝安装（不支持降级）`,
      };
    }
    if (this._state.minVersionError) {
      return { ...this.getStatus(), ok: false, error: this._state.minVersionError };
    }
    if (!fs.existsSync(this._state.installerPath)) {
      return { ...this.getStatus(), ok: false, error: '更新包不存在，请重新下载' };
    }

    this._busy = true;
    let helperPath = '';
    try {
      await fsp.mkdir(this.updatesDir, { recursive: true });
      const prepared = await this._prepareHelper(defaultHelperDir(), { log: this.logSink });
      const helperDir = prepared.dir;
      const stamp = `${Date.now()}-${process.pid}`;
      const base = path.join(this.updatesDir, `apply-${this._state.latest || 'update'}-${stamp}`);
      const plan = {
        version: this._state.latest,
        fromVersion: this._state.current || this.app.getVersion(),
        kind: asset.kind,
        assetPath: this._state.installerPath,
        installRoot: this.installRoot,
        dataDir: this.dataDir,
        updatesDir: this.updatesDir,
        appPid: process.pid,
        resultPath: this.resultPath,
        handshakePath: `${base}.started.json`,
        pendingPath: this.pendingPath,
        logPath: `${base}.log`,
        msiLog: `${base}.msi.log`,
        serviceName: SERVICE_NAME,
        sha256: asset.sha256,
        size: Number(asset.size) || 0,
        thumbprint: SIGNER_THUMBPRINT,
      };
      // 助手脚本放在 ProgramData（或用户私有临时目录），不能放在普通用户可写的
      // <DATA_DIR>/updates 里，否则其他本地用户可在 UAC 窗口内替换脚本。
      helperPath = path.join(helperDir, `apply-${this._state.latest || 'update'}-${stamp}.ps1`);
      // Windows PowerShell 5.1 需要 BOM 才能正确读取中文路径/中文日志。
      fs.writeFileSync(helperPath, `\uFEFF${buildApplyScript(plan)}`, 'utf8');
      fs.writeFileSync(this.pendingPath, JSON.stringify({
        ...plan,
        helperPath,
        helperDir,
        startedAt: new Date().toISOString(),
      }, null, 2), 'utf8');

      this._setState({
        phase: 'installing',
        error: '',
        warning: '',
        message: '正在请求管理员授权…',
        helperPath,
        logPath: plan.logPath,
      });
      this._log({ event: 'install-launch', version: plan.version, kind: plan.kind, helperPath, helperDir });

      const launch = await this._launchHelper(helperPath, plan.handshakePath);
      if (!launch.ok) {
        this._busy = false;
        this._clearPending(launch.cancelled ? 'uac-cancelled' : 'launch-failed');
        try { await fsp.unlink(helperPath); } catch { /* ignore */ }
        this._state = {
          ...this._state,
          phase: launch.cancelled ? 'ready' : 'error',
          busy: false,
          error: launch.error,
          warning: launch.cancelled ? launch.error : '',
          message: launch.cancelled ? '安装已取消' : '',
          helperPid: 0,
          updatedAt: Date.now(),
        };
        this._log({ event: 'install-launch-failed', error: launch.error, cancelled: launch.cancelled });
        this._emitStatus();
        return { ...this.getStatus(), ok: false, cancelled: launch.cancelled, error: launch.error };
      }

      const started = await waitForJsonFile(plan.handshakePath, 20000);
      if (!started) {
        this._busy = false;
        this._clearPending('helper-handshake-timeout');
        try { await fsp.unlink(helperPath); } catch { /* ignore */ }
        this._state = {
          ...this._state,
          phase: 'error',
          busy: false,
          error: '安装助手未能启动，请打开更新日志查看原因',
          message: '',
          updatedAt: Date.now(),
        };
        this._log({ event: 'install-helper-timeout', helperPath });
        this._emitStatus();
        return { ...this.getStatus(), ok: false, error: this._state.error };
      }

      // 助手已接管，应用即将退出；不能保持 _busy=true 把后续操作永久锁死。
      this._busy = false;
      this._installWaitingExit = true;
      this._installStartedAt = Date.now();
      this._state = {
        ...this._state,
        phase: 'installing',
        busy: false,
        helperPid: launch.pid,
        message: '安装助手已启动，应用退出后将自动安装并重启',
        updatedAt: Date.now(),
      };
      this._log({ event: 'install-helper-started', helperPid: launch.pid });
      this._emitStatus();
      return { ...this.getStatus(), ok: true, helperPid: launch.pid, helperStarted: started };
    } catch (error) {
      this._busy = false;
      this._clearPending('install-error');
      const message = String(error.message || error);
      this._state = {
        ...this._state,
        phase: 'error',
        busy: false,
        error: message,
        message: '',
        updatedAt: Date.now(),
      };
      this._log({ event: 'install-error', error: message, helperPath });
      this._emitStatus();
      return { ...this.getStatus(), ok: false, error: message };
    }
  }

  /**
   * 上次安装失败后，重新校验保存的更新包（不信任磁盘上的旧状态）再重试。
   */
  async retryInstall() {
    const waiting = this._installWaitError();
    if (waiting) return { ...this.getStatus(), ok: false, error: waiting };
    const last = this.readLastResult();
    if (!last || last.ok) {
      return { ...this.getStatus(), ok: false, error: '没有可重试的失败更新记录' };
    }
    if (!last.installerPath || !/^[a-f0-9]{64}$/i.test(String(last.sha256 || '')) || !(Number(last.size) > 0)) {
      return { ...this.getStatus(), ok: false, error: '上次更新未记录完整校验信息，请重新检查更新' };
    }
    if (last.kind !== 'msi' && last.kind !== 'nsis') {
      return { ...this.getStatus(), ok: false, error: '上次更新不是 MSI/NSIS 安装类型，无法自动重试' };
    }
    const currentVersion = normalizeVersion(this.app && this.app.getVersion ? this.app.getVersion() : '');
    const lastTarget = normalizeVersion(last.targetVersion);
    if (!lastTarget) {
      return { ...this.getStatus(), ok: false, error: '上次更新没有记录目标版本，无法重试' };
    }
    if (currentVersion && compareVersions(lastTarget, currentVersion) <= 0) {
      return {
        ...this.getStatus(),
        ok: false,
        error: `上次记录的目标版本 v${lastTarget} 不高于当前版本 v${currentVersion}，已拒绝降级重试`,
      };
    }
    if (!fs.existsSync(last.installerPath)) {
      return { ...this.getStatus(), ok: false, error: '上次的更新包已不存在，请重新下载' };
    }
    try {
      const stat = await fsp.stat(last.installerPath);
      if (stat.size !== last.size) throw new Error('更新包大小已变化，拒绝重试');
      const sha256 = await sha256File(last.installerPath);
      if (!safeEqualHex(sha256, last.sha256)) throw new Error('更新包 SHA-256 已变化，拒绝重试');
      const signature = evaluateSignature(await this._verifySignature(last.installerPath));
      if (!signature.ok) throw new Error(`代码签名校验失败：${signature.reason}`);
      this._state = {
        ...this._state,
        phase: 'ready',
        latest: lastTarget,
        current: currentVersion || this._state.current,
        hasUpdate: true,
        minVersion: '',
        minVersionError: '',
        kind: last.kind,
        kindLabel: KIND_LABEL[last.kind] || last.kind,
        asset: {
          kind: last.kind,
          url: '',
          sha256: last.sha256,
          size: last.size,
          filename: path.basename(last.installerPath),
        },
        canDownload: true,
        canAutoInstall: true,
        manualOnly: false,
        installerPath: last.installerPath,
        stagedDir: '',
        verified: true,
        verification: {
          sha256,
          size: stat.size,
          signatureStatus: signature.status,
          signatureMessage: signature.statusMessage,
          signerThumbprint: signature.thumbprint,
          signerSubject: signature.subject,
          trusted: signature.trusted,
          warning: signature.warning || '',
        },
        warning: signature.warning || '',
        error: '',
        message: '旧更新包已重新校验，准备重试安装',
        updatedAt: Date.now(),
      };
      this._emitStatus();
      return this.install();
    } catch (error) {
      const message = String(error.message || error);
      this._state = {
        ...this._state,
        phase: 'error',
        error: message,
        updatedAt: Date.now(),
      };
      this._emitStatus();
      return { ...this.getStatus(), ok: false, error: message };
    }
  }
}

module.exports = {
  UpdateManager,
  UPDATE_REPO,
  UPDATE_PAGE,
  UPDATE_API,
  UPDATE_MANIFEST_URL,
  SIGNER_THUMBPRINT,
  SERVICE_NAME,
  KIND_LABEL,
  normalizeVersion,
  compareVersions,
  assertSafeUrl,
  parseManifest,
  parseReleaseApi,
  normalizeAsset,
  sanitizeFilename,
  detectInstallKind,
  hasMsiRegistration,
  parseMsiUninstallRecords,
  extractZipSafely,
  prepareHelperDirectory,
  hardenDirectoryAcl,
  sha256File,
  safeEqualHex,
  verifyAuthenticode,
  evaluateSignature,
  buildInstallerPlan,
  buildApplyScript,
  resultStatus,
  readVersionFromExe,
};
