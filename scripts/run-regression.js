#!/usr/bin/env node
'use strict';

// ============================================================================
// FileUpdate 安装包回归编排器（单入口）
//
// 目标：
//   对 MSI / NSIS / 单文件便携版 / 文件夹便携版 执行同一套可重复回归：
//   复位 -> 安装 -> 证书/服务/菜单 -> 启动 -> UI -> Web API -> 卸载 -> 清理
//   输出 JSON 证据（test/，gitignored）与 Markdown 报告（docs/评审/）。
//
// 安全原则：
//   1. 只按精确 DisplayName=FileUpdate 与安装目录归属识别本产品；
//      不按 FileUpdate* 通配符卸载，不触碰其它产品。
//   2. 安装/卸载/复位必须显式 --yes，且要求管理员。
//   3. 默认不卸载“本次运行之前已存在”的安装，除非显式 --uninstall。
//   4. 内嵌 exe 签名检查使用 7z 只读解包，不运行安装器。
//
// 不修改：src/、engine/、electron-builder.yml、构建/签名脚本、版本号。
// ============================================================================

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HARNESS_SCHEMA = 1;
const DEFAULT_THUMBPRINT = '61901A0CA21455F60A7A188EEC1E9AB0757788D5';
const SERVICE_NAME = 'FileUpdateService';
const PRODUCT_NAMES = ['FileUpdate'];
const EXPECTED_UPGRADE_CODE = '{9D4F2E6A-3B7C-4D1E-9A52-6C8F0B1D2E34}';

const PACKAGE_LABELS = {
  msi: 'MSI',
  nsis: 'NSIS 安装版',
  portable: '单文件便携版',
  'portable-folder': '文件夹便携版',
};

const PHASE_ORDER = [
  ['preflight', '静态预检'],
  ['reset', '本机复位'],
  ['install', '安装'],
  ['verify', '安装后校验'],
  ['cert', '证书信任'],
  ['service', 'Windows 服务'],
  ['menu', '右键菜单'],
  ['launch', '启动与 CDP'],
  ['ui', 'UI 页面/动作'],
  ['web', 'Web API'],
  ['engine', 'L1 引擎套件'],
  ['uninstall', '卸载'],
  ['cleanup', '清理与残留'],
];

const PLAN_STEPS = [
  ['preflight', '产物存在、SHA-256、版本一致性、安装包签名、内嵌 FileUpdate.exe 签名、证书资产、现有安装基线'],
  ['reset', '仅按精确 DisplayName=FileUpdate 与安装目录归属卸载旧版本，清理本产品菜单/服务/目录'],
  ['install', 'MSI: msiexec /i /qn；NSIS: Setup.exe /S；便携版跳过安装'],
  ['verify', '安装目录文件清单、卸载登记项、应用 exe 版本'],
  ['cert', 'CurrentUser/LocalMachine 的 Root + TrustedPublisher 证书自动信任'],
  ['service', 'FileUpdateService 存在、自启、运行、二进制位于安装目录'],
  ['menu', 'Directory/* 右键菜单命令指向本安装目录且包含 --inplace "%1"'],
  ['launch', '以 --remote-debugging-port 启动，校验 app.info/version/dataDir 并截图'],
  ['ui', 'test-ui-pages.js、test-ui-actions.js：7 主页面 + 设置子页 + 关键动作'],
  ['web', '健康检查、无令牌拒绝、令牌 fragment、路径任务、上传/下载'],
  ['engine', 'test-engine/edge/cancel/restart/rar/watch/service（开发引擎 build）'],
  ['uninstall', 'MSI 产品码或 NSIS 卸载器静默卸载（仅本次安装或显式 --uninstall）'],
  ['cleanup', '停止进程、恢复测试配置、清理临时解包目录、检查残留'],
];

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const result = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      result._.push(token);
      continue;
    }
    const body = token.slice(2);
    const eq = body.indexOf('=');
    const rawKey = eq >= 0 ? body.slice(0, eq) : body;
    const key = rawKey.replace(/-([a-z])/g, (_m, letter) => letter.toUpperCase());
    if (eq >= 0) {
      result[key] = body.slice(eq + 1);
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      result[key] = next;
      index += 1;
    } else {
      result[key] = true;
    }
  }
  return result;
}

function splitList(value) {
  if (!value || value === true) return [];
  return String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizePackage(value) {
  if (!value) return '';
  const key = String(value).toLowerCase();
  if (key === 'msi') return 'msi';
  if (key === 'nsis' || key === 'setup' || key === 'exe') return 'nsis';
  if (key === 'portable' || key === 'single') return 'portable';
  if (key === 'portable-folder' || key === 'folder' || key === 'zip') return 'portable-folder';
  throw new Error(`未知包类型：${value}（可选 msi|nsis|portable|portable-folder）`);
}

function buildConfig() {
  const args = parseArgs(process.argv.slice(2));
  const pkgMeta = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = String(args.version || pkgMeta.version);
  const packageType = normalizePackage(args.package);
  const planOnly = Boolean(args.planOnly || args.plan) || !packageType;
  const staticOnly = Boolean(args.staticOnly || args.static || args.preflightOnly);
  const renderOnly = Boolean(args.renderOnly || args.render);
  const skipPhases = new Set(splitList(args.skip).map((item) => item.toLowerCase()));
  const onlyPhases = new Set(splitList(args.only).map((item) => item.toLowerCase()));
  const evidenceRoot = path.resolve(ROOT, String(args.evidenceRoot || path.join('test', 'regression')));
  const reportPath = path.resolve(
    ROOT,
    String(args.report || path.join('docs', '评审', `回归执行结果-${version}.md`)),
  );
  const debugPort = Number(args.debugPort || 9333);
  const webPort = Number(args.webPort || 980);
  const expectedThumbprint = String(args.expectedThumbprint || DEFAULT_THUMBPRINT)
    .replace(/\s/g, '')
    .toUpperCase();
  return {
    args,
    version,
    packageType,
    planOnly,
    staticOnly,
    renderOnly,
    skipPhases,
    onlyPhases,
    evidenceRoot,
    reportPath,
    debugPort,
    webPort,
    expectedThumbprint,
    yes: Boolean(args.yes),
    reset: Boolean(args.reset),
    uninstall: Boolean(args.uninstall),
    keepWork: Boolean(args.keepWork),
    noReport: Boolean(args.noReport),
    noUninstall: Boolean(args.noUninstall),
    cleanupPortableData: Boolean(args.cleanupPortableData),
    installDirOverride: args.installDir ? path.resolve(ROOT, String(args.installDir)) : '',
    exeOverride: args.exe ? path.resolve(ROOT, String(args.exe)) : '',
    timeoutScale: Number(args.timeoutScale || 1),
  };
}

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function asArray(value) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'object') return Object.values(value);
  return [value];
}

function versionShort(value) {
  const text = String(value || '').trim();
  const match = text.match(/\d+(\.\d+){1,3}/);
  if (!match) return '';
  return match[0].split('.').slice(0, 3).join('.');
}

function normalizeThumbprint(value) {
  return String(value || '').replace(/\s/g, '').toUpperCase();
}

function redact(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(redact);
  const clone = {};
  for (const [key, item] of Object.entries(value)) {
    if (/token/i.test(key)) clone[key] = item ? '***' : '';
    else if (typeof item === 'object') clone[key] = redact(item);
    else clone[key] = item;
  }
  return clone;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function walkFiles(dir, predicate, options = {}, depth = 0) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  const maxDepth = options.maxDepth === undefined ? 6 : options.maxDepth;
  if (depth > maxDepth) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (options.skipDirs && options.skipDirs.some((name) => entry.name.toLowerCase() === name.toLowerCase())) continue;
      results.push(...walkFiles(full, predicate, options, depth + 1));
    } else if (!predicate || predicate(full, entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function writeJson(file, value) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  return file;
}

// ---------------------------------------------------------------------------
// Process execution
// ---------------------------------------------------------------------------

function runProcess(file, args, options = {}) {
  const {
    cwd = ROOT,
    env = {},
    timeoutMs = 120000,
    logFile = '',
    logHeader = '',
  } = options;
  return new Promise((resolve) => {
    const started = Date.now();
    let child;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    try {
      child = spawn(file, args, {
        cwd,
        env: { ...process.env, ...env },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ code: -1, error: error.message, stdout, stderr, timedOut, durationMs: 0 });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      } catch {
        /* ignore */
      }
    }, Math.max(1000, timeoutMs));
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, error: error.message, stdout, stderr, timedOut, durationMs: Date.now() - started });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      if (logFile) {
        try {
          ensureDir(path.dirname(logFile));
          const head = [
            `# ${new Date().toISOString()} ${logHeader || file}`,
            `# cwd: ${cwd}`,
            `# code: ${code} timedOut: ${timedOut} durationMs: ${durationMs}`,
            '',
          ].join('\n');
          fs.appendFileSync(logFile, `${head}${stdout}${stderr ? `\n[stderr]\n${stderr}` : ''}\n`, 'utf8');
        } catch {
          /* ignore */
        }
      }
      resolve({ code, stdout, stderr, timedOut, durationMs, pid: child.pid });
    });
  });
}

function cdpFetch(port, pathname, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: pathname, timeout: timeoutMs }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(new Error(`invalid JSON from CDP: ${error.message}`));
        }
      });
    });
    request.on('timeout', () => { request.destroy(new Error('CDP timeout')); });
    request.on('error', reject);
  });
}

async function getCdpTargets(port) {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    try {
      const targets = await cdpFetch(port, '/json');
      if (Array.isArray(targets) && targets.length) return targets;
    } catch {
      /* retry */
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`CDP 未就绪：http://127.0.0.1:${port}/json`);
}

function cdpCommand(webSocketUrl, method, params = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket === 'undefined') {
      reject(new Error('当前 Node 不支持全局 WebSocket（需要 Node 22+）'));
      return;
    }
    const socket = new WebSocket(webSocketUrl);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { socket.close(); } catch { /* ignore */ }
      reject(new Error(`CDP 命令超时：${method}`));
    }, timeoutMs);
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* ignore */ }
      if (error) reject(error);
      else resolve(value);
    };
    socket.addEventListener('open', () => {
      try {
        socket.send(JSON.stringify({ id: 1, method, params }));
      } catch (error) {
        finish(error);
      }
    }, { once: true });
    socket.addEventListener('error', () => finish(new Error(`CDP 连接失败：${webSocketUrl}`)), { once: true });
    socket.addEventListener('message', (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.id !== 1) return;
      if (message.error) {
        finish(new Error(`CDP ${method} 失败：${message.error.message || JSON.stringify(message.error)}`));
        return;
      }
      finish(null, message.result);
    });
  });
}

async function cdpEvaluate(webSocketUrl, expression, timeoutMs = 30000) {
  const result = await cdpCommand(webSocketUrl, 'Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  }, timeoutMs);
  if (result && result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || 'CDP evaluate 异常');
  }
  return result ? result.result && result.result.value : undefined;
}

async function captureScreenshot(webSocketUrl, file) {
  await cdpCommand(webSocketUrl, 'Page.enable', {}, 15000);
  const result = await cdpCommand(webSocketUrl, 'Page.captureScreenshot', { format: 'png' }, 30000);
  if (!result || !result.data) throw new Error('截图返回为空');
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
  return file;
}

// ---------------------------------------------------------------------------
// Context / checks
// ---------------------------------------------------------------------------

function createContext(cfg) {
  const stamp = new Date();
  const runId = `${stamp.toISOString().replace(/[-:]/g, '').replace(/\..+/, '')}-${process.pid}-${crypto
    .randomBytes(3)
    .toString('hex')}`;
  const runDir = path.join(cfg.evidenceRoot, cfg.version, cfg.packageType || 'plan', runId);
  const tmpDir = path.join(cfg.evidenceRoot, '.work', runId);
  ensureDir(path.join(runDir, 'logs'));
  ensureDir(path.join(runDir, 'work'));
  ensureDir(tmpDir);
  return {
    cfg,
    runId,
    runDir,
    tmpDir,
    startedAt: new Date().toISOString(),
    checks: [],
    evidence: [],
    artifact: { path: '', size: 0, sha256: '', fileVersion: '', productVersion: '' },
    installDir: '',
    appExe: '',
    appDir: '',
    baseline: null,
    detect: null,
    appInfo: null,
    ws: '',
    childPid: 0,
    installedByHarness: false,
    configBefore: null,
    configChanged: false,
    launchOk: false,
    uninstalled: false,
    portableDataDir: '',
    portableDataExisted: false,
    extraction: null,
  };
}

function addEvidence(ctx, file, kind, note = '') {
  if (!file) return '';
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) return '';
  const record = {
    path: path.relative(ROOT, abs).replace(/\\/g, '/'),
    kind: kind || 'file',
    note,
  };
  if (!ctx.evidence.some((item) => item.path === record.path)) ctx.evidence.push(record);
  return record.path;
}

function skipCheck(ctx, id, phase, name, reason) {
  const record = {
    id,
    phase,
    name,
    status: 'skip',
    detail: reason,
    evidence: [],
    startedAt: new Date().toISOString(),
    durationMs: 0,
  };
  ctx.checks.push(record);
  console.log(`SKIP  ${id}  ${reason}`);
  return record;
}

function isCheckSkipped(ctx, id, phase) {
  const { skipPhases, onlyPhases } = ctx.cfg;
  if (skipPhases.has(id) || skipPhases.has(phase)) return true;
  if (onlyPhases.size === 0) return false;
  const dependencies = new Set(onlyPhases);
  if (dependencies.has('ui') || dependencies.has('web')) {
    dependencies.add('preflight');
    dependencies.add('launch');
  }
  return !dependencies.has(phase);
}

async function runCheck(ctx, id, phase, name, fn, options = {}) {
  if (!options.force && isCheckSkipped(ctx, id, phase)) {
    return skipCheck(ctx, id, phase, name, options.skippedReason || '被 --skip/--only 排除');
  }
  if (options.when === false) {
    return skipCheck(ctx, id, phase, name, options.reason || '前置条件不满足');
  }
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const evidenceStart = ctx.evidence.length;
  try {
    const value = await fn();
    const newEvidence = ctx.evidence.slice(evidenceStart).map((item) => item.path);
    if (value && value.skip) {
      const record = {
        id,
        phase,
        name,
        status: 'skip',
        detail: String(value.detail || value.skip),
        evidence: [...new Set([...asArray(value.evidence).filter(Boolean), ...newEvidence])],
        startedAt,
        durationMs: Date.now() - started,
      };
      ctx.checks.push(record);
      console.log(`SKIP  ${id}  ${record.detail}`);
      return record;
    }
    const detail = typeof value === 'string' ? value : (value && value.detail) || '通过';
    const explicit = typeof value === 'object' && value ? asArray(value.evidence).filter(Boolean) : [];
    const evidence = [...new Set([...explicit, ...newEvidence])];
    const record = {
      id,
      phase,
      name,
      status: 'pass',
      detail,
      evidence,
      startedAt,
      durationMs: Date.now() - started,
    };
    ctx.checks.push(record);
    console.log(`PASS  ${id}  ${detail}`);
    return record;
  } catch (error) {
    const newEvidence = ctx.evidence.slice(evidenceStart).map((item) => item.path);
    const record = {
      id,
      phase,
      name,
      status: 'fail',
      detail: String(error && error.message ? error.message : error),
      stack: String(error && error.stack ? error.stack : ''),
      evidence: [...new Set(newEvidence)],
      startedAt,
      durationMs: Date.now() - started,
    };
    ctx.checks.push(record);
    console.error(`FAIL  ${id}  ${record.detail}`);
    return record;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// ---------------------------------------------------------------------------
// PowerShell bridge
// ---------------------------------------------------------------------------

function createPsBridge(ctx) {
  let counter = 0;
  return async function ps(action, payload = {}, options = {}) {
    const index = (counter += 1);
    const inPath = path.join(ctx.runDir, 'work', `ps-${String(index).padStart(2, '0')}-${action}.in.json`);
    const outPath = path.join(ctx.runDir, 'work', `ps-${String(index).padStart(2, '0')}-${action}.out.json`);
    writeJson(inPath, payload);
    const result = await runProcess(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-File', path.join(ROOT, 'scripts', 'regression-windows.ps1'),
        '-Action', action,
        '-PayloadPath', inPath,
        '-ResultPath', outPath,
      ],
      {
        cwd: ROOT,
        timeoutMs: options.timeoutMs || 600000,
        logFile: path.join(ctx.runDir, 'logs', `ps-${action}.log`),
        logHeader: `powershell ${action}`,
      },
    );
    if (!fs.existsSync(outPath)) {
      throw new Error(`PowerShell ${action} 未产生结果（exit=${result.code}）：${(result.stderr || '').slice(-400)}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(outPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new Error(`PowerShell ${action} 结果不是合法 JSON：${error.message}`);
    }
    if (parsed.ok === false) throw new Error(`PowerShell ${action} 失败：${parsed.error}`);
    return parsed.data;
  };
}

// ---------------------------------------------------------------------------
// Artifact / package helpers
// ---------------------------------------------------------------------------

function defaultArtifactCandidates(packageType, version) {
  if (packageType === 'msi') return [`FileUpdate-${version}-x64.msi`];
  if (packageType === 'nsis') return [`FileUpdate-Setup-${version}-x64.exe`];
  if (packageType === 'portable') return [`FileUpdate-Portable-${version}.exe`];
  if (packageType === 'portable-folder') {
    return [`FileUpdate-Portable-${version}-Folder.zip`, `FileUpdate-Portable-${version}`, `FileUpdate-Portable-${version}-Folder`];
  }
  return [];
}

function resolveArtifact(ctx) {
  const { cfg } = ctx;
  if (cfg.exeOverride) {
    return { path: cfg.exeOverride, source: '--exe' };
  }
  const dist = path.join(ROOT, 'dist');
  for (const name of defaultArtifactCandidates(cfg.packageType, cfg.version)) {
    const candidate = path.join(dist, name);
    if (fs.existsSync(candidate)) return { path: candidate, source: 'dist' };
  }
  return { path: '', source: 'dist' };
}

async function prepareArtifact(ctx) {
  const resolved = resolveArtifact(ctx);
  ctx.artifact.path = resolved.path;
  if (!resolved.path || !fs.existsSync(resolved.path)) return false;
  const stat = fs.statSync(resolved.path);
  ctx.artifact.size = stat.size;
  if (ctx.cfg.packageType === 'portable-folder') {
    if (stat.isDirectory()) {
      ctx.appDir = resolved.path;
    } else {
      const extracted = path.join(ctx.tmpDir, 'folder-app');
      removeDir(extracted);
      ensureDir(extracted);
      if (/\.zip$/i.test(resolved.path)) {
        const seven = path.join(ROOT, 'engine', 'tools', '7z.exe');
        const result = await runProcess(seven, ['x', '-y', `-o${extracted}`, resolved.path], {
          timeoutMs: 600000,
          logFile: path.join(ctx.runDir, 'logs', 'extract-folder.log'),
          logHeader: '7z extract portable folder zip',
        });
        assert(result.code === 0 || fs.existsSync(extracted), `解压文件夹便携版失败：exit=${result.code}`);
      } else {
        throw new Error('文件夹便携版仅支持目录或 .zip');
      }
      const exe = findFirstFile(extracted, (name) => name.toLowerCase() === 'fileupdate.exe', 4);
      assert(exe, '解压后的文件夹便携版中未找到 FileUpdate.exe');
      // 使用包含 FileUpdate.exe 的目录作为 appDir
      ctx.appDir = path.dirname(exe);
    }
  }
  return true;
}

function findFirstFile(dir, predicate, maxDepth = 6, depth = 0) {
  if (!fs.existsSync(dir) || depth > maxDepth) return '';
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return '';
  }
  for (const entry of entries) {
    if (entry.isFile() && predicate(entry.name, path.join(dir, entry.name))) return path.join(dir, entry.name);
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = findFirstFile(path.join(dir, entry.name), predicate, maxDepth, depth + 1);
    if (found) return found;
  }
  return '';
}

async function extractSevenZip(ctx, archive, outDir, logName) {
  const seven = path.join(ROOT, 'engine', 'tools', '7z.exe');
  assert(fs.existsSync(seven), `缺少 7z.exe：${seven}`);
  removeDir(outDir);
  ensureDir(outDir);
  const result = await runProcess(seven, ['x', '-y', `-o${outDir}`, archive], {
    timeoutMs: 900000,
    logFile: path.join(ctx.runDir, 'logs', logName),
    logHeader: `7z x ${path.basename(archive)}`,
  });
  return result;
}

async function extractEmbeddedApp(ctx) {
  const { packageType } = ctx.cfg;
  const work = path.join(ctx.tmpDir, 'embedded');
  removeDir(work);
  ensureDir(work);

  if (packageType === 'portable-folder') {
    const appExe = path.join(ctx.appDir, 'FileUpdate.exe');
    const certFile = findFirstFile(ctx.appDir, (name) => name.toLowerCase() === 'fileupdate-selfsigned.cer', 3);
    assert(fs.existsSync(appExe), `文件夹便携版缺少 FileUpdate.exe：${appExe}`);
    return { appExe, certFile, layoutRoot: ctx.appDir, source: 'folder' };
  }

  if (packageType === 'msi') {
    const msiDir = path.join(work, 'msi');
    await extractSevenZip(ctx, ctx.artifact.path, msiDir, 'extract-msi.log');
    const rows = asArray((await ctx.ps('msi-files', { msi: ctx.artifact.path })).rows);
    const appRow = rows.find((row) => /(?:^|\|)FileUpdate\.exe$/i.test(String(row.fileName || '')));
    const certRow = rows.find((row) => /FileUpdate-SelfSigned\.cer$/i.test(String(row.fileName || '')));
    assert(appRow, 'MSI File 表中未找到 FileUpdate.exe');
    const cabFiles = fs.readdirSync(msiDir).filter((name) => /\.cab$/i.test(name)).map((name) => path.join(msiDir, name));
    assert(cabFiles.length, 'MSI 解包后未找到 cab 文件');
    const appExe = await extractCabMember(ctx, cabFiles, appRow.file, path.join(work, 'app'), 'msi-app-extract.log');
    assert(appExe, `未能从 MSI cab 提取 ${appRow.file}`);
    let certFile = '';
    if (certRow) {
      try {
        certFile = await extractCabMember(ctx, cabFiles, certRow.file, path.join(work, 'cert'), 'msi-cert-extract.log');
      } catch {
        certFile = '';
      }
    }
    return { appExe, certFile, layoutRoot: msiDir, source: 'msi' };
  }

  // NSIS / portable: 7z -> app-64.7z -> app files
  const outer = path.join(work, 'outer');
  await extractSevenZip(ctx, ctx.artifact.path, outer, `extract-${packageType}.log`);
  const nested = findFirstFile(outer, (name) => name.toLowerCase() === 'app-64.7z', 5)
    || findFirstFile(outer, (name) => name.toLowerCase().endsWith('.7z'), 5);
  let layoutRoot = outer;
  let appExe = '';
  if (nested) {
    layoutRoot = path.join(work, 'app');
    await extractSevenZip(ctx, nested, layoutRoot, `extract-${packageType}-app.log`);
    appExe = findFirstFile(layoutRoot, (name) => name.toLowerCase() === 'fileupdate.exe', 6);
  } else {
    appExe = findFirstFile(outer, (name) => name.toLowerCase() === 'fileupdate.exe', 6);
  }
  assert(appExe, `${PACKAGE_LABELS[packageType]} 中未找到内嵌 FileUpdate.exe`);
  const certFile = findFirstFile(layoutRoot, (name) => name.toLowerCase() === 'fileupdate-selfsigned.cer', 5);
  return { appExe, certFile, layoutRoot, source: packageType };
}

async function extractCabMember(ctx, cabFiles, member, outDir, logName) {
  const seven = path.join(ROOT, 'engine', 'tools', '7z.exe');
  removeDir(outDir);
  ensureDir(outDir);
  for (const cab of cabFiles) {
    const result = await runProcess(seven, ['e', '-y', cab, member, `-o${outDir}`], {
      timeoutMs: 600000,
      logFile: path.join(ctx.runDir, 'logs', logName),
      logHeader: `7z e ${path.basename(cab)} ${member}`,
    });
    const candidate = path.join(outDir, member);
    if (fs.existsSync(candidate) && fs.statSync(candidate).size > 0) {
      return candidate;
    }
    if (result.code === 0) {
      const files = fs.readdirSync(outDir);
      if (files.length) return path.join(outDir, files[0]);
    }
  }
  return '';
}

function expectedInstallDir(ctx) {
  if (ctx.cfg.installDirOverride) return ctx.cfg.installDirOverride;
  if (ctx.cfg.packageType === 'portable') {
    return ctx.artifact.path ? path.dirname(ctx.artifact.path) : '';
  }
  if (ctx.cfg.packageType === 'portable-folder') return ctx.appDir;
  return 'C:\\Program Files\\FileUpdate';
}

function targetAppExe(ctx) {
  if (ctx.cfg.packageType === 'portable') return ctx.artifact.path;
  if (ctx.cfg.packageType === 'portable-folder') return path.join(ctx.appDir, 'FileUpdate.exe');
  return path.join(ctx.installDir, 'FileUpdate.exe');
}

// ---------------------------------------------------------------------------
// Phases
// ---------------------------------------------------------------------------

async function phasePreflight(ctx) {
  await runCheck(ctx, 'env', 'preflight', '运行环境与工具链', async () => {
    const seven = path.join(ROOT, 'engine', 'tools', '7z.exe');
    assert(process.platform === 'win32', `仅支持 Windows，当前为 ${process.platform}`);
    assert(Number(process.versions.node.split('.')[0]) >= 22, `Node 版本过低：${process.versions.node}（需要 22+）`);
    assert(fs.existsSync(seven), `缺少 7z.exe：${seven}`);
    const pwsh = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], {
      windowsHide: true,
      encoding: 'utf8',
    });
    assert(pwsh.status === 0, 'powershell.exe 不可用');
    return `Windows ${os.release()} / Node ${process.versions.node} / PowerShell ${String(pwsh.stdout).trim()} / 7z 可用`;
  });

  const prepared = await prepareArtifact(ctx);
  const artifactMissingReason = `未找到 ${PACKAGE_LABELS[ctx.cfg.packageType] || ''} 产物；请用 --exe 指定或先构建 ${ctx.cfg.version}`;

  await runCheck(ctx, 'artifact.exists', 'preflight', '产物存在且大小合理', async () => {
    if (!prepared) return { skip: true, detail: artifactMissingReason };
    const stat = fs.statSync(ctx.artifact.path);
    assert(stat.isFile() || ctx.cfg.packageType === 'portable-folder', '产物路径不是文件');
    assert(stat.size > 1024 * 1024, `产物过小：${stat.size} bytes`);
    return `${path.relative(ROOT, ctx.artifact.path)}，${(stat.size / 1024 / 1024).toFixed(1)} MB`;
  });

  await runCheck(ctx, 'artifact.hash', 'preflight', '产物 SHA-256', async () => {
    if (!prepared) return { skip: true, detail: artifactMissingReason };
    if (fs.statSync(ctx.artifact.path).isDirectory()) {
      return { skip: true, detail: '文件夹便携版是目录，不做单文件哈希；请以目录内容/构建产物记录为准' };
    }
    ctx.artifact.sha256 = await sha256File(ctx.artifact.path);
    writeJson(path.join(ctx.runDir, 'artifact.json'), {
      path: path.relative(ROOT, ctx.artifact.path),
      size: ctx.artifact.size,
      sha256: ctx.artifact.sha256,
      mtime: fs.statSync(ctx.artifact.path).mtime.toISOString(),
      packageType: ctx.cfg.packageType,
      version: ctx.cfg.version,
    });
    addEvidence(ctx, path.join(ctx.runDir, 'artifact.json'), 'json', '产物元数据');
    return ctx.artifact.sha256.slice(0, 16) + '…';
  });

  await runCheck(ctx, 'artifact.version', 'preflight', '产物版本/产品标识一致', async () => {
    if (!prepared) return { skip: true, detail: artifactMissingReason };
    const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert(versionShort(packageJson.version) === versionShort(ctx.cfg.version),
      `package.json 版本 ${packageJson.version} 与目标 ${ctx.cfg.version} 不一致`);
    const base = path.basename(ctx.artifact.path);
    assert(base.includes(ctx.cfg.version), `产物文件名不含目标版本：${base}`);
    let detail = `文件名与 package.json 均为 ${ctx.cfg.version}`;
    if (ctx.cfg.packageType === 'portable-folder' && fs.statSync(ctx.artifact.path).isDirectory()) {
      const info = asArray((await ctx.ps('file-info', { paths: [path.join(ctx.appDir, 'FileUpdate.exe')] })).files)[0];
      assert(info && info.exists, '文件夹便携版中未找到 FileUpdate.exe');
      assert(versionShort(info.fileVersion) === versionShort(ctx.cfg.version),
        `FileUpdate.exe FileVersion=${info.fileVersion}，与目标 ${ctx.cfg.version} 不一致`);
      return `目录版本通过 FileUpdate.exe FileVersion=${info.fileVersion} 校验`;
    }
    if (ctx.cfg.packageType === 'msi') {
      const properties = asArray((await ctx.ps('msi-properties', { msi: ctx.artifact.path })).properties);
      const map = Object.fromEntries(properties.map((row) => [row.name, row.value]));
      writeJson(path.join(ctx.runDir, 'msi-properties.json'), redact(map));
      addEvidence(ctx, path.join(ctx.runDir, 'msi-properties.json'), 'json', 'MSI 属性');
      assert(versionShort(map.ProductVersion) === versionShort(ctx.cfg.version),
        `MSI ProductVersion=${map.ProductVersion}，与目标 ${ctx.cfg.version} 不一致`);
      assert(map.ProductName === 'FileUpdate', `MSI ProductName=${map.ProductName}`);
      assert(String(map.UpgradeCode).toUpperCase() === EXPECTED_UPGRADE_CODE,
        `MSI UpgradeCode=${map.UpgradeCode}，与固定升级码不一致`);
      detail += `；ProductVersion=${map.ProductVersion}，UpgradeCode 保持固定`;
    } else {
      const info = asArray((await ctx.ps('file-info', { paths: [ctx.artifact.path] })).files)[0];
      if (info && info.fileVersion) {
        assert(versionShort(info.fileVersion) === versionShort(ctx.cfg.version),
          `产物 FileVersion=${info.fileVersion}，与目标 ${ctx.cfg.version} 不一致`);
        detail += `；FileVersion=${info.fileVersion}`;
      }
    }
    return detail;
  });

  await runCheck(ctx, 'artifact.signature', 'preflight', '安装包 Authenticode 签名', async () => {
    if (!prepared) return { skip: true, detail: artifactMissingReason };
    if (fs.statSync(ctx.artifact.path).isDirectory()) {
      return { skip: true, detail: '文件夹便携版没有安装器；应用签名在 artifact.embedded 中检查' };
    }
    if (ctx.cfg.packageType === 'portable-folder') {
      return { skip: true, detail: 'zip 不适用 Authenticode；内部 exe 签名由 artifact.embedded 校验' };
    }
    const sig = asArray((await ctx.ps('signature', { paths: [ctx.artifact.path] })).files)[0];
    assert(sig && sig.exists, '安装包不存在');
    const thumbprint = normalizeThumbprint(sig.signerThumbprint);
    assert(sig.status !== 'NotSigned' && thumbprint, `安装包未签名（status=${sig.status}）`);
    assert(thumbprint === ctx.cfg.expectedThumbprint,
      `签名指纹 ${thumbprint || '(空)'} 与期望 ${ctx.cfg.expectedThumbprint} 不一致`);
    writeJson(path.join(ctx.runDir, 'installer-signature.json'), redact(sig));
    addEvidence(ctx, path.join(ctx.runDir, 'installer-signature.json'), 'json', '安装包签名');
    return `${sig.status}；${sig.signerSubject}`;
  });

  await runCheck(ctx, 'artifact.embedded', 'preflight', '内嵌 FileUpdate.exe 签名与证书资产', async () => {
    if (!prepared) return { skip: true, detail: artifactMissingReason };
    const extracted = await extractEmbeddedApp(ctx);
    ctx.extraction = extracted;
    const sig = asArray((await ctx.ps('signature', { paths: [extracted.appExe] })).files)[0];
    const thumbprint = normalizeThumbprint(sig && sig.signerThumbprint);
    let certInfo = null;
    let certError = '';
    if (extracted.certFile) {
      certInfo = asArray((await ctx.ps('cert-file', { paths: [extracted.certFile] })).files)[0];
    } else {
      certError = '包内未找到 FileUpdate-SelfSigned.cer';
    }
    const evidence = {
      source: extracted.source,
      appExeFound: Boolean(sig && sig.exists),
      appExeSize: sig ? sig.size : 0,
      appFileVersion: sig ? sig.fileVersion : '',
      appProductVersion: sig ? sig.productVersion : '',
      appSignatureStatus: sig ? sig.status : 'NotFound',
      appSignerSubject: sig ? sig.signerSubject : '',
      appSignerThumbprint: thumbprint,
      expectedThumbprint: ctx.cfg.expectedThumbprint,
      certFile: extracted.certFile ? path.basename(extracted.certFile) : '',
      certThumbprint: certInfo ? normalizeThumbprint(certInfo.thumbprint) : '',
      certSubject: certInfo ? certInfo.subject : '',
      certError,
    };
    writeJson(path.join(ctx.runDir, 'embedded-signature.json'), evidence);
    addEvidence(ctx, path.join(ctx.runDir, 'embedded-signature.json'), 'json', '内嵌 exe 签名/证书');
    for (const name of ['extract-msi.log', `extract-${ctx.cfg.packageType}.log`, 'msi-app-extract.log']) {
      addEvidence(ctx, path.join(ctx.runDir, 'logs', name), 'log', '解包日志');
    }
    assert(sig && sig.exists, '未提取到内嵌 FileUpdate.exe');
    assert(sig.status !== 'NotSigned' && thumbprint, `内嵌 FileUpdate.exe 未签名（status=${sig.status}）`);
    assert(thumbprint === ctx.cfg.expectedThumbprint,
      `内嵌 FileUpdate.exe 签名指纹 ${thumbprint || '(空)'} 与期望不一致`);
    assert(certInfo && !certError,
      certError || `包内证书无法读取（指纹=${evidence.certThumbprint || '(空)'}）`);
    assert(normalizeThumbprint(certInfo.thumbprint) === ctx.cfg.expectedThumbprint,
      `包内证书指纹 ${certInfo.thumbprint} 与期望不一致`);
    if (!ctx.cfg.keepWork) removeDir(path.join(ctx.tmpDir, 'embedded'));
    return `内嵌 exe ${sig.status}，指纹一致；包内证书指纹一致；FileVersion=${sig.fileVersion || 'n/a'}`;
  });

  await runCheck(ctx, 'baseline.detect', 'preflight', '现有安装基线', async () => {
    const detected = await ctx.ps('detect', {
      installDir: ctx.installDir || expectedInstallDir(ctx),
      serviceName: SERVICE_NAME,
      productNames: PRODUCT_NAMES,
      thumbprint: ctx.cfg.expectedThumbprint,
    });
    ctx.baseline = detected;
    ctx.detect = detected;
    writeJson(path.join(ctx.runDir, 'detect-baseline.json'), redact(detected));
    addEvidence(ctx, path.join(ctx.runDir, 'detect-baseline.json'), 'json', '现有安装基线');
    const entries = asArray(detected.uninstallEntries);
    const service = detected.service || {};
    const certs = detected.certs || {};
    const trusted = (certs.userRoot && certs.userRoot.found && certs.userPublisher && certs.userPublisher.found)
      || (certs.machineRoot && certs.machineRoot.found && certs.machinePublisher && certs.machinePublisher.found);
    return `已安装登记项=${entries.length}，服务=${service.installed ? service.state : '未安装'}，证书已信任=${Boolean(trusted)}，当前用户管理员=${Boolean(detected.elevated)}`;
  });
}

async function phaseReset(ctx) {
  if (ctx.cfg.packageType === 'portable' || ctx.cfg.packageType === 'portable-folder') {
    await runCheck(ctx, 'reset.detect', 'reset', '便携版旧进程/菜单清理', async () => {
      if (!ctx.cfg.reset) return { skip: true, detail: '未指定 --reset' };
      if (!ctx.cfg.yes) return { skip: true, detail: '需要 --yes 明确授权' };
      const result = await ctx.ps('reset', {
        installDir: ctx.installDir || expectedInstallDir(ctx),
        artifactPath: ctx.cfg.packageType === 'portable' ? ctx.artifact.path : '',
        removeDir: false,
        dryRun: false,
        serviceName: SERVICE_NAME,
        productNames: PRODUCT_NAMES,
        logPath: path.join(ctx.runDir, 'logs', 'reset-msi.log'),
      });
      writeJson(path.join(ctx.runDir, 'reset.json'), redact(result));
      addEvidence(ctx, path.join(ctx.runDir, 'reset.json'), 'json', '复位动作');
      return `已执行 ${asArray(result.actions).length} 个复位动作`;
    });
    return;
  }

  if (!ctx.cfg.reset) {
    await runCheck(ctx, 'reset.skip', 'reset', '本机复位', async () => ({
      skip: true,
      detail: '未指定 --reset；保留现有安装（如需重装请加 --reset）',
    }));
    return;
  }

  await runCheck(ctx, 'reset.run', 'reset', '卸载旧版本并清理本产品残留', async () => {
    if (!ctx.cfg.yes) return { skip: true, detail: '需要 --yes 明确授权' };
    const detected = ctx.detect || (await ctx.ps('detect', {
      installDir: ctx.installDir || expectedInstallDir(ctx),
      serviceName: SERVICE_NAME,
      productNames: PRODUCT_NAMES,
      thumbprint: ctx.cfg.expectedThumbprint,
    }));
    if (!detected.elevated) return { skip: true, detail: '需要管理员权限' };
    const result = await ctx.ps('reset', {
      installDir: ctx.installDir || expectedInstallDir(ctx),
      artifactPath: ctx.artifact.path,
      removeDir: true,
      dryRun: false,
      serviceName: SERVICE_NAME,
      productNames: PRODUCT_NAMES,
      logPath: path.join(ctx.runDir, 'logs', 'reset-msi.log'),
    });
    writeJson(path.join(ctx.runDir, 'reset.json'), redact(result));
    addEvidence(ctx, path.join(ctx.runDir, 'reset.json'), 'json', '复位动作');
    const remaining = result.after || {};
    // 复位后必须刷新 ctx.detect：install.run 会用 ctx.detect 判断“是否还有旧安装”，
    // 不刷新就会拿复位前的登记项误判为“--reset 未清理干净”而拒绝安装。
    ctx.detect = remaining;
    const remainingEntries = asArray(remaining.uninstallEntries);
    assert(remainingEntries.length === 0,
      `复位后仍有 FileUpdate 卸载登记项：${remainingEntries.map((item) => item.keyName).join(', ')}`);
    if (remaining.service && remaining.service.installed) {
      assert(!remaining.service.binaryUnder, '复位后服务仍指向安装目录');
    }
    return `复位动作 ${asArray(result.actions).length} 项，残留登记项 0`;
  });
}

async function phaseInstall(ctx) {
  const { packageType } = ctx.cfg;
  if (packageType === 'portable' || packageType === 'portable-folder') {
    await runCheck(ctx, 'install.run', 'install', '便携版安装', async () => ({
      skip: true,
      detail: '便携版不写系统安装；由 launch 阶段直接启动验证',
    }));
    return;
  }

  await runCheck(ctx, 'install.run', 'install', '静默安装', async () => {
    if (!ctx.artifact.path) return { skip: true, detail: '产物缺失' };
    if (!ctx.cfg.yes) return { skip: true, detail: '需要 --yes 明确授权（当前仅静态检查）' };
    const detected = ctx.detect || {};
    if (!detected.elevated) return { skip: true, detail: '需要管理员权限才能执行 perMachine 安装' };
    const entries = asArray(detected.uninstallEntries);
    if (entries.length) {
      const installedVersion = versionShort(entries[0].displayVersion);
      if (!ctx.cfg.reset) {
        if (installedVersion === versionShort(ctx.cfg.version)) {
          return { skip: true, detail: `已安装 ${entries[0].displayVersion || '同版本'}；跳过安装（如需重装加 --reset）` };
        }
        throw new Error(`已安装 ${entries[0].displayVersion || '未知版本'}，与目标 ${ctx.cfg.version} 不一致；请先 --reset`);
      }
      throw new Error('存在旧安装但 --reset 未成功清理，拒绝覆盖安装');
    }
    const result = await ctx.ps('install', {
      kind: packageType,
      exe: ctx.artifact.path,
      installDir: ctx.installDir,
      logPath: path.join(ctx.runDir, 'logs', `${packageType}-install.log`),
    });
    ctx.installedByHarness = true;
    ctx.detect = null;
    writeJson(path.join(ctx.runDir, 'install.json'), redact(result));
    addEvidence(ctx, path.join(ctx.runDir, 'install.json'), 'json', '安装结果');
    addEvidence(ctx, path.join(ctx.runDir, 'logs', `${packageType}-install.log`), 'log', '安装日志');
    const ok = result.exitCode === 0 || result.exitCode === 3010 || result.exitCode === 1641;
    assert(ok, `安装失败：exit=${result.exitCode}（详见安装日志）`);
    assert(result.appExeExists, `安装后未找到 ${path.join(ctx.installDir, 'FileUpdate.exe')}`);
    return `exit=${result.exitCode}，耗时 ${(result.durationMs / 1000).toFixed(1)}s，安装目录存在=${result.installDirExists}`;
  });

  await runCheck(ctx, 'install.entry', 'install', '卸载登记项（精确匹配）', async () => {
    if (!ctx.installedByHarness) return { skip: true, detail: '本次未执行安装' };
    const detected = await ctx.ps('detect', {
      installDir: ctx.installDir,
      serviceName: SERVICE_NAME,
      productNames: PRODUCT_NAMES,
      thumbprint: ctx.cfg.expectedThumbprint,
    });
    ctx.detect = detected;
    writeJson(path.join(ctx.runDir, 'detect-installed.json'), redact(detected));
    addEvidence(ctx, path.join(ctx.runDir, 'detect-installed.json'), 'json', '安装后检测');
    // PowerShell 侧单条记录会序列化成对象而不是数组；不能把对象字段当成多条记录。
    const rawEntries = detected.uninstallEntries;
    const allEntries = rawEntries && !Array.isArray(rawEntries) && rawEntries.displayName
      ? [rawEntries]
      : asArray(rawEntries);
    // PowerShell 单条记录会序列化成对象；取主 ARP 项，版本字段只做展示/告警。
    const entries = allEntries;
    assert(entries.length >= 1,
      `未找到 FileUpdate 卸载登记项（全部 ${allEntries.length} 项）`);
    const entry = entries.find((item) =>
      item && item.displayName === 'FileUpdate' &&
      /msiexec|Uninstall FileUpdate\.exe/i.test(String(item.uninstallString || ''))) ||
      entries.find((item) => item && item.productCode) ||
      entries[0];
    assert(entry.displayName === 'FileUpdate', `DisplayName 非精确匹配：${entry.displayName}`);
    if (packageType === 'msi') {
      assert(entry.productCode && /msiexec/i.test(entry.uninstallString),
        `MSI 卸载串异常：${entry.uninstallString}`);
    } else {
      assert(/Uninstall FileUpdate\.exe/i.test(entry.uninstallString),
        `NSIS 卸载串异常：${entry.uninstallString}`);
    }
    return `${entry.displayName} ${entry.displayVersion}；${entry.uninstallString}`;
  });
}

async function phaseVerify(ctx) {
  const { packageType } = ctx.cfg;
  const appExe = targetAppExe(ctx);

  await runCheck(ctx, 'verify.files', 'verify', '安装目录文件清单', async () => {
    if (!ctx.artifact.path) return { skip: true, detail: '产物缺失' };
    const required = packageType === 'portable' || packageType === 'portable-folder'
      ? [appExe]
      : [
        appExe,
        path.join(ctx.installDir, 'resources', 'engine', 'java.exe'),
        path.join(ctx.installDir, 'resources', 'engine', 'service', 'javaw.exe'),
        path.join(ctx.installDir, 'resources', 'cert', 'FileUpdate-SelfSigned.cer'),
      ];
    const missing = required.filter((file) => !fs.existsSync(file));
    assert(missing.length === 0, `缺少文件：${missing.map((file) => path.relative(ROOT, file)).join(', ')}`);
    return `${required.length} 个关键文件齐全`;
  });

  await runCheck(ctx, 'verify.layout', 'verify', '包内布局（引擎/服务/证书）', async () => {
    if (!ctx.artifact.path) return { skip: true, detail: '产物缺失' };
    if (packageType === 'portable') {
      return { skip: true, detail: '单文件便携版为自解压包，布局在 launch 阶段验证' };
    }
    const root = packageType === 'portable'
      ? path.dirname(ctx.artifact.path)
      : packageType === 'portable-folder'
        ? ctx.appDir
        : ctx.installDir;
    const resources = path.join(root, 'resources');
    const engine = path.join(resources, 'engine', 'java.exe');
    const service = path.join(resources, 'engine', 'service', 'javaw.exe');
    const cert = path.join(resources, 'cert', 'FileUpdate-SelfSigned.cer');
    const present = {
      engine: fs.existsSync(engine),
      service: fs.existsSync(service),
      cert: fs.existsSync(cert),
      appAsar: fs.existsSync(path.join(resources, 'app.asar')),
    };
    writeJson(path.join(ctx.runDir, 'layout.json'), present);
    addEvidence(ctx, path.join(ctx.runDir, 'layout.json'), 'json', '包内布局');
    assert(present.engine && present.service && present.cert && present.appAsar,
      `布局不完整：${JSON.stringify(present)}`);
    return 'engine/service/cert/app.asar 齐全';
  });
}

async function phaseCert(ctx) {
  await runCheck(ctx, 'cert.trust', 'cert', '自签名证书自动信任', async () => {
    if (!ctx.launchOk) return { skip: true, detail: '应用未启动，无法验证自动信任' };
    let detected = null;
    let trusted = false;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      detected = await ctx.ps('detect', {
        installDir: ctx.installDir,
        serviceName: SERVICE_NAME,
        productNames: PRODUCT_NAMES,
        thumbprint: ctx.cfg.expectedThumbprint,
      });
      const certs = detected.certs || {};
      const userBoth = Boolean(certs.userRoot && certs.userRoot.found && certs.userPublisher && certs.userPublisher.found);
      const machineBoth = Boolean(certs.machineRoot && certs.machineRoot.found && certs.machinePublisher && certs.machinePublisher.found);
      trusted = userBoth || machineBoth;
      if (trusted) break;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    ctx.detect = detected;
    const certs = detected.certs || {};
    writeJson(path.join(ctx.runDir, 'certs.json'), certs);
    addEvidence(ctx, path.join(ctx.runDir, 'certs.json'), 'json', '证书存储检查');
    const summary = [
      `CurrentUser Root=${Boolean(certs.userRoot && certs.userRoot.found)}`,
      `CurrentUser TrustedPublisher=${Boolean(certs.userPublisher && certs.userPublisher.found)}`,
      `LocalMachine Root=${Boolean(certs.machineRoot && certs.machineRoot.found)}`,
      `LocalMachine TrustedPublisher=${Boolean(certs.machinePublisher && certs.machinePublisher.found)}`,
    ].join('，');
    // 1.0.23+ 安全策略：安装器/应用不再自动把自签名证书导入 Root/TrustedPublisher
    // （红队报告要求“默认不修改机器根存储”）。因此“未信任”是预期行为，
    // 这里按策略记为跳过，而不是失败。
    if (!trusted) {
      return { skip: true, detail: `1.0.23+ 策略不自动导入自签名证书（预期）：${summary}` };
    }
    return summary;
  });

  await runCheck(ctx, 'cert.app-signature', 'cert', '安装后应用签名可信', async () => {
    if (!ctx.launchOk) return { skip: true, detail: '应用未启动' };
    const sig = asArray((await ctx.ps('signature', { paths: [targetAppExe(ctx)] })).files)[0];
    assert(sig && sig.exists, `未找到 ${targetAppExe(ctx)}`);
    const thumbprint = normalizeThumbprint(sig.signerThumbprint);
    assert(thumbprint === ctx.cfg.expectedThumbprint, `签名指纹不一致：${thumbprint}`);
    // 自签名证书未入根时状态是 UnknownError/NotTrusted，但签名者指纹正确即可信。
    const acceptedStatus = new Set(['Valid', 'UnknownError', 'NotTrusted']);
    assert(acceptedStatus.has(sig.status),
      `签名状态 ${sig.status}（仅接受 Valid/UnknownError/NotTrusted + 固定指纹）`);
    writeJson(path.join(ctx.runDir, 'app-signature.json'), redact(sig));
    addEvidence(ctx, path.join(ctx.runDir, 'app-signature.json'), 'json', '应用签名');
    return `${sig.status}；${sig.signerSubject}`;
  });
}

async function phaseService(ctx) {
  const { packageType } = ctx.cfg;
  await runCheck(ctx, 'service.state', 'service', 'FileUpdateService 注册与运行', async () => {
    if (packageType === 'portable' || packageType === 'portable-folder') {
      return { skip: true, detail: '便携版默认不注册 Windows 服务' };
    }
    if (!ctx.installDir) return { skip: true, detail: '安装目录未知' };
    const detected = await ctx.ps('detect', {
      installDir: ctx.installDir,
      serviceName: SERVICE_NAME,
      productNames: PRODUCT_NAMES,
      thumbprint: ctx.cfg.expectedThumbprint,
    });
    ctx.detect = detected;
    const service = detected.service || {};
    writeJson(path.join(ctx.runDir, 'service.json'), service);
    addEvidence(ctx, path.join(ctx.runDir, 'service.json'), 'json', '服务状态');
    assert(service.installed, 'FileUpdateService 未安装（安装器未执行服务注册）');
    assert(service.binaryUnder, `服务二进制不在安装目录：${service.binaryPath}`);
    assert(service.running, `服务未运行：${service.state}`);
    assert(/auto/i.test(service.startMode), `服务启动类型不是自动：${service.startMode}`);
    assert(/FileUpdate/i.test(service.displayName), `服务显示名异常：${service.displayName}`);
    return `${service.state}，${service.startMode}，${service.binaryPath}`;
  });
}

async function phaseMenu(ctx) {
  const { packageType } = ctx.cfg;
  await runCheck(ctx, 'menu.registered', 'menu', '右键菜单指向本安装', async () => {
    if (!ctx.installDir) return { skip: true, detail: '安装目录未知' };
    const detected = await ctx.ps('detect', {
      installDir: ctx.installDir,
      serviceName: SERVICE_NAME,
      productNames: PRODUCT_NAMES,
      thumbprint: ctx.cfg.expectedThumbprint,
    });
    ctx.detect = detected;
    const menus = detected.menus || {};
    const expectedExe = packageType === 'portable'
      ? ctx.artifact.path
      : path.join(ctx.installDir, 'FileUpdate.exe');
    const candidates = packageType === 'portable'
      ? [menus.portableDir, menus.portableFile]
      : [menus.hklmDirectory, menus.hklmFile, menus.hkcuDirectory, menus.hkcuFile];
    const complete = candidates.filter((entry) => {
      if (!entry || !entry.exists) return false;
      const command = String(entry.command || '');
      return command.toLowerCase().includes(expectedExe.toLowerCase()) && /--inplace\s+"?%1"?/i.test(command);
    });
    writeJson(path.join(ctx.runDir, 'menu.json'), menus);
    addEvidence(ctx, path.join(ctx.runDir, 'menu.json'), 'json', '右键菜单');
    if (complete.length < 2 && (packageType === 'portable' || packageType === 'portable-folder')) {
      return { skip: true, detail: '便携版未注册右键菜单（允许）' };
    }
    assert(complete.length >= 2,
      `未找到完整的 Directory/* 菜单对；期望命令指向 ${expectedExe} 且包含 --inplace "%1"`);
    return `${complete.length} 个菜单项指向 ${path.basename(expectedExe)}`;
  });
}

async function phaseLaunch(ctx) {
  const { packageType } = ctx.cfg;
  ctx.installDir = ctx.installDir || expectedInstallDir(ctx);
  const appExe = targetAppExe(ctx);
  ctx.appExe = appExe;

  await runCheck(ctx, 'launch.start', 'launch', '启动应用（CDP）', async () => {
    if (!fs.existsSync(appExe)) return { skip: true, detail: `应用不存在：${appExe}` };
    if (!ctx.cfg.yes) return { skip: true, detail: '需要 --yes 明确授权（启动会修改测试配置）' };
    const detected = await ctx.ps('detect', {
      installDir: ctx.installDir,
      serviceName: SERVICE_NAME,
      productNames: PRODUCT_NAMES,
      thumbprint: ctx.cfg.expectedThumbprint,
    });
    ctx.detect = detected;
    const running = asArray(detected.processes).filter((item) => item.path
      && path.resolve(item.path).toLowerCase() === path.resolve(appExe).toLowerCase());
    if (running.length) {
      if (!ctx.cfg.yes) {
        throw new Error(`应用已在运行（PID ${running.map((item) => item.pid).join(',')}）；请关闭或加 --yes 允许终止`);
      }
      await ctx.ps('kill', { paths: [appExe], installDir: ctx.installDir });
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    if (packageType === 'portable' || packageType === 'portable-folder') {
      ctx.portableDataDir = packageType === 'portable'
        ? path.join(path.dirname(appExe), 'FileUpdate-Data')
        : path.join(path.dirname(appExe), 'data');
      ctx.portableDataExisted = fs.existsSync(ctx.portableDataDir);
    }
    const args = [`--remote-debugging-port=${ctx.cfg.debugPort}`];
    // ELECTRON_RUN_AS_NODE=1 会让 Electron 以 Node 模式启动（报
    // "bad option: --remote-debugging-port" 后立即退出），CDP 永远起不来。
    // 回归 harness 必须把该变量从子进程环境中移除。
    const childEnv = { ...process.env };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    const child = spawn(appExe, args, {
      cwd: path.dirname(appExe),
      detached: false,
      stdio: 'ignore',
      windowsHide: false,
      env: childEnv,
    });
    ctx.childPid = child.pid || 0;
    child.on('error', () => { /* recorded via CDP failure */ });
    const targets = await getCdpTargets(ctx.cfg.debugPort);
    const page = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    assert(page, 'CDP 中没有 page target');
    ctx.ws = page.webSocketDebuggerUrl;
    const info = await cdpEvaluate(ctx.ws, 'window.fileupdate.app.info()', 20000);
    assert(info && info.version, '无法读取 app.info()');
    ctx.appInfo = info;
    assert(versionShort(info.version) === versionShort(ctx.cfg.version),
      `应用版本 ${info.version} 与目标 ${ctx.cfg.version} 不一致`);
    assert(info.isPackaged === true, '应用未以打包形态运行');
    ctx.launchOk = true;
    writeJson(path.join(ctx.runDir, 'app-info.json'), redact(info));
    addEvidence(ctx, path.join(ctx.runDir, 'app-info.json'), 'json', '应用运行信息');
    return `PID ${ctx.childPid}，版本 ${info.version}，engineMode=${info.engineMode}，dataDir=${info.dataDir}`;
  });

  await runCheck(ctx, 'launch.screenshot', 'launch', '主界面截图', async () => {
    if (!ctx.launchOk) return { skip: true, detail: '应用未启动' };
    const file = path.join(ctx.runDir, 'screenshots', 'overview.png');
    await captureScreenshot(ctx.ws, file);
    addEvidence(ctx, file, 'image', '主界面截图');
    return 'screenshots/overview.png';
  });

  await runCheck(ctx, 'launch.smoke', 'launch', '主界面导航与版本展示', async () => {
    if (!ctx.launchOk) return { skip: true, detail: '应用未启动' };
    const value = await cdpEvaluate(ctx.ws, `(() => {
      const navs = Array.from(document.querySelectorAll('[data-nav]'));
      return {
        navs: navs.length,
        title: (document.querySelector('#pageTitle')?.innerText || '').trim(),
        bodyLength: (document.body?.innerText || '').length,
      };
    })()`, 15000);
    assert(value && value.navs >= 7, `导航项不足：${value && value.navs}`);
    assert(value.bodyLength > 200, '页面内容为空');
    return `导航 ${value.navs} 项，当前标题「${value.title}」`;
  });
}

async function phaseUi(ctx) {
  await runCheck(ctx, 'ui.pages', 'ui', 'UI 全页面巡检', async () => {
    if (!ctx.launchOk) return { skip: true, detail: '应用未启动' };
    const resultFile = path.join(ROOT, 'test', 'ui-pages-result.json');
    try { fs.rmSync(resultFile, { force: true }); } catch { /* ignore */ }
    const run = await runProcess(process.execPath, [path.join(ROOT, 'scripts', 'test-ui-pages.js')], {
      cwd: ROOT,
      env: { FU_CDP_URL: `http://127.0.0.1:${ctx.cfg.debugPort}/json` },
      timeoutMs: 240000,
      logFile: path.join(ctx.runDir, 'logs', 'ui-pages.log'),
      logHeader: 'test-ui-pages.js',
    });
    assert(!run.timedOut, 'UI 页面巡检超时');
    assert(run.code === 0, `UI 页面巡检失败：${(run.stderr || run.stdout).split('\n').slice(-6).join(' / ')}`);
    let parsed = null;
    if (fs.existsSync(resultFile)) {
      parsed = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
      fs.copyFileSync(resultFile, path.join(ctx.runDir, 'ui-pages-result.json'));
      addEvidence(ctx, path.join(ctx.runDir, 'ui-pages-result.json'), 'json', 'UI 页面结果');
    }
    const pages = parsed ? asArray(parsed.results).length : 0;
    const settings = parsed ? asArray(parsed.subpages).length : 0;
    return `页面 ${pages}，设置子页 ${settings}，失败 0`;
  });

  await runCheck(ctx, 'ui.actions', 'ui', 'UI 关键动作', async () => {
    if (!ctx.launchOk) return { skip: true, detail: '应用未启动' };
    const resultFile = path.join(ROOT, 'test', 'ui-actions-result.json');
    try { fs.rmSync(resultFile, { force: true }); } catch { /* ignore */ }
    const run = await runProcess(process.execPath, [path.join(ROOT, 'scripts', 'test-ui-actions.js')], {
      cwd: ROOT,
      env: { FU_CDP_URL: `http://127.0.0.1:${ctx.cfg.debugPort}/json` },
      timeoutMs: 240000,
      logFile: path.join(ctx.runDir, 'logs', 'ui-actions.log'),
      logHeader: 'test-ui-actions.js',
    });
    assert(!run.timedOut, 'UI 动作测试超时');
    assert(run.code === 0, `UI 动作测试失败：${(run.stderr || run.stdout).split('\n').slice(-6).join(' / ')}`);
    let parsed = null;
    if (fs.existsSync(resultFile)) {
      parsed = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
      fs.copyFileSync(resultFile, path.join(ctx.runDir, 'ui-actions-result.json'));
      addEvidence(ctx, path.join(ctx.runDir, 'ui-actions-result.json'), 'json', 'UI 动作结果');
    }
    return `${asArray(parsed).length} 个动作通过`;
  });
}

async function httpJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  let data = null;
  try { data = await response.json(); } catch { data = null; }
  return { status: response.status, ok: response.ok, data };
}

async function phaseWeb(ctx) {
  const { cfg } = ctx;
  if (!ctx.launchOk) {
    await runCheck(ctx, 'web.health', 'web', 'Web 服务健康检查', async () => ({
      skip: true,
      detail: '应用未启动',
    }));
    return;
  }

  const desiredToken = String(cfg.args.webToken || `regression-${ctx.runId.slice(-8)}`);
  const desiredPort = Number(cfg.webPort);
  let actualToken = desiredToken;
  let actualPort = desiredPort;

  await runCheck(ctx, 'web.configure', 'web', 'Web 服务配置与重启', async () => {
    const current = await cdpEvaluate(ctx.ws, 'window.fileupdate.engine.rpc("get_config", {}, 15000)', 30000);
    assert(current && typeof current === 'object', '无法读取引擎配置');
    ctx.configBefore = current;
    writeJson(path.join(ctx.runDir, 'work', 'config-before.json'), redact(current));
    addEvidence(ctx, path.join(ctx.runDir, 'work', 'config-before.json'), 'json', 'Web 测试前配置（令牌已脱敏）');
    const desired = {
      ...current,
      webEnabled: true,
      webBind: '127.0.0.1',
      webPort: desiredPort,
      webAllowPathJobs: true,
      webToken: desiredToken,
    };
    const same = Boolean(current.webEnabled)
      && Number(current.webPort) === desiredPort
      && Boolean(current.webAllowPathJobs)
      && String(current.webToken || '') === desiredToken;
    ctx.configChanged = !same;

    const readInfo = async () => {
      try {
        return await cdpEvaluate(ctx.ws, 'window.fileupdate.web.info()', 20000);
      } catch {
        return null;
      }
    };
    const restartWeb = async () => {
      if (ctx.appInfo && ctx.appInfo.engineMode === 'service') {
        await ctx.ps('service-restart', { name: SERVICE_NAME, installDir: ctx.installDir });
      } else {
        await cdpEvaluate(ctx.ws, 'window.fileupdate.web.restart()', 30000);
      }
    };
    const waitInfo = async (timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      let info = null;
      while (Date.now() < deadline) {
        info = await readInfo();
        if (info && info.running && info.port) return info;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      return info;
    };

    if (!same) {
      const updated = await cdpEvaluate(
        ctx.ws,
        `window.fileupdate.engine.rpc("update_config", { config: ${JSON.stringify(desired)} }, 15000)`,
        30000,
      );
      assert(updated !== undefined, 'update_config 无返回');
      await restartWeb();
    }

    let info = await waitInfo(ctx.configChanged ? 60000 : 15000);
    if (info && info.port) actualPort = Number(info.port);
    if (info && info.token) actualToken = String(info.token);

    const healthy = async () => {
      try {
        const health = await httpJson(`http://127.0.0.1:${actualPort}/api/health`, {
          headers: { 'x-fileupdate-token': actualToken },
        });
        return Boolean(health.ok && health.data && health.data.ok);
      } catch {
        return false;
      }
    };
    let ready = false;
    for (let attempt = 0; attempt < 30 && !ready; attempt += 1) {
      ready = await healthy();
      if (!ready) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (!ready) {
      // 配置未变化但服务未监听（例如服务刚被外部重启）时，再显式重启一次。
      await restartWeb();
      info = await waitInfo(60000);
      if (info && info.port) actualPort = Number(info.port);
      if (info && info.token) actualToken = String(info.token);
      for (let attempt = 0; attempt < 30 && !ready; attempt += 1) {
        ready = await healthy();
        if (!ready) await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    assert(ready, `Web 服务在端口 ${actualPort} 未就绪（检查 webEnabled/端口占用/服务状态）`);
    return `端口 ${actualPort} 就绪${ctx.configChanged ? '（已写入测试配置并重启）' : ''}`;
  });

  await runCheck(ctx, 'web.auth', 'web', 'Web 鉴权（无令牌拒绝/有令牌通过）', async () => {
    const noToken = await httpJson(`http://127.0.0.1:${actualPort}/api/state`);
    assert(noToken.status === 401 || noToken.status === 403,
      `无令牌访问应被拒绝，实际 HTTP ${noToken.status}`);
    const withToken = await httpJson(`http://127.0.0.1:${actualPort}/api/state`, {
      headers: { 'x-fileupdate-token': actualToken },
    });
    assert(withToken.ok && withToken.data && withToken.data.ok !== false,
      `令牌访问失败：HTTP ${withToken.status}`);
    return `无令牌=${noToken.status}，有令牌=${withToken.status}`;
  });

  await runCheck(ctx, 'web.token-fragment', 'web', 'Web 令牌不进入查询串', async () => {
    const info = await cdpEvaluate(ctx.ws, 'window.fileupdate.web.info()', 20000);
    const url = String((info && info.url) || '');
    if (!url) return { skip: true, detail: 'Web 服务未返回 URL' };
    assert(!/[?&]token=/i.test(url), `Web URL 在查询串暴露令牌：${url.replace(/token=[^&#]+/i, 'token=***')}`);
    if (info.token) {
      assert(url.includes('#token='), `Web URL 未使用 fragment 携带令牌：${url.replace(/#.*/, '#…')}`);
      actualToken = String(info.token);
      actualPort = Number(info.port) || actualPort;
    }
    return 'URL 使用 #token= fragment';
  });

  await runCheck(ctx, 'web.api', 'web', 'Web API 路径任务/上传/下载', async () => {
    const fixture = path.join(ROOT, 'test', 'runtime', 'source');
    ensureDir(fixture);
    if (!fs.existsSync(path.join(fixture, 'hello.txt'))) {
      fs.writeFileSync(path.join(fixture, 'hello.txt'), 'web api regression fixture', 'utf8');
    }
    const run = await runProcess(process.execPath, [path.join(ROOT, 'scripts', 'test-web.js')], {
      cwd: ROOT,
      env: {
        FU_WEB_URL: `http://127.0.0.1:${actualPort}`,
        FU_WEB_TOKEN: actualToken,
      },
      timeoutMs: 600000,
      logFile: path.join(ctx.runDir, 'logs', 'web-api.log'),
      logHeader: 'test-web.js',
    });
    addEvidence(ctx, path.join(ctx.runDir, 'logs', 'web-api.log'), 'log', 'Web API 日志');
    assert(!run.timedOut, 'Web API 测试超时');
    assert(run.code === 0, `Web API 测试失败：${(run.stderr || run.stdout).split('\n').slice(-8).join(' / ')}`);
    const tail = (run.stdout || '').trim().split('\n').slice(-3).join('；');
    return tail || 'Web API 测试通过';
  });
}

async function stopApp(ctx) {
  if (!ctx.appExe) return;
  try {
    await ctx.ps('kill', { paths: [ctx.appExe], installDir: ctx.installDir });
  } catch {
    /* ignore */
  }
  if (ctx.childPid) {
    try {
      spawnSync('taskkill.exe', ['/PID', String(ctx.childPid), '/T', '/F'], { windowsHide: true });
    } catch {
      /* ignore */
    }
  }
  ctx.launchOk = false;
}

async function phaseUninstall(ctx) {
  const { packageType } = ctx.cfg;
  if (packageType === 'portable' || packageType === 'portable-folder') {
    await runCheck(ctx, 'uninstall.run', 'uninstall', '便携版卸载', async () => ({
      skip: true,
      detail: '便携版无系统安装；清理动作见 cleanup 阶段',
    }));
    return;
  }

  const shouldUninstall = (ctx.installedByHarness || ctx.cfg.uninstall) && !ctx.cfg.noUninstall;

  await runCheck(ctx, 'uninstall.run', 'uninstall', '静默卸载', async () => {
    if (!shouldUninstall) {
      return {
        skip: true,
        detail: ctx.installedByHarness
          ? '已指定 --no-uninstall'
          : '本次未安装（保留既有安装；如需卸载加 --uninstall）',
      };
    }
    if (!ctx.cfg.yes) return { skip: true, detail: '需要 --yes 明确授权' };
    const before = ctx.detect || (await ctx.ps('detect', {
      installDir: ctx.installDir,
      serviceName: SERVICE_NAME,
      productNames: PRODUCT_NAMES,
      thumbprint: ctx.cfg.expectedThumbprint,
    }));
    if (!asArray(before.uninstallEntries).length && !(before.service && before.service.installed)) {
      return { skip: true, detail: '未检测到精确匹配的 FileUpdate 安装，无需卸载' };
    }
    const result = await ctx.ps('uninstall', {
      kind: packageType,
      installDir: ctx.installDir,
      logPath: path.join(ctx.runDir, 'logs', `${packageType}-uninstall.log`),
      productNames: PRODUCT_NAMES,
    });
    writeJson(path.join(ctx.runDir, 'uninstall.json'), redact(result));
    addEvidence(ctx, path.join(ctx.runDir, 'uninstall.json'), 'json', '卸载结果');
    addEvidence(ctx, path.join(ctx.runDir, 'logs', `${packageType}-uninstall.log`), 'log', '卸载日志');
    if (!result.resolved) {
      throw new Error(`未找到本产品卸载目标：${result.reason}`);
    }
    const code = result.exitCode;
    assert(code === 0 || code === 3010 || code === 1641 || code === 1605,
      `卸载失败：exit=${code}`);
    ctx.uninstalled = true;
    ctx.detect = result.remaining || null;
    return `exit=${code}，耗时 ${(result.durationMs / 1000).toFixed(1)}s`;
  });

  await runCheck(ctx, 'uninstall.residual', 'uninstall', '卸载残留检查', async () => {
    if (!ctx.uninstalled) return { skip: true, detail: '本次未执行卸载' };
    const detected = await ctx.ps('detect', {
      installDir: ctx.installDir,
      serviceName: SERVICE_NAME,
      productNames: PRODUCT_NAMES,
      thumbprint: ctx.cfg.expectedThumbprint,
    });
    ctx.detect = detected;
    writeJson(path.join(ctx.runDir, 'detect-uninstalled.json'), redact(detected));
    addEvidence(ctx, path.join(ctx.runDir, 'detect-uninstalled.json'), 'json', '卸载后检测');
    const entries = asArray(detected.uninstallEntries);
    assert(entries.length === 0, `仍有卸载登记项：${entries.map((item) => item.keyName).join(', ')}`);
    assert(!detected.service || !detected.service.installed, 'FileUpdateService 仍存在');
    const menus = detected.menus || {};
    const staleMenus = ['hklmDirectory', 'hklmFile', 'hkcuDirectory', 'hkcuFile']
      .map((key) => menus[key])
      .filter((entry) => entry && entry.exists && String(entry.command || '').toLowerCase()
        .includes((ctx.installDir || '').toLowerCase()) && ctx.installDir);
    assert(staleMenus.length === 0, `仍有指向安装目录的右键菜单：${staleMenus.map((item) => item.key).join(', ')}`);
    const appExe = path.join(ctx.installDir, 'FileUpdate.exe');
    assert(!fs.existsSync(appExe), `应用 exe 仍存在：${appExe}`);
    const leftover = fs.existsSync(ctx.installDir);
    const note = leftover ? `；安装目录仍有数据残留：${ctx.installDir}（data 目录按设计保留）` : '';
    return `登记项 0、服务 0、菜单 0、app exe 0${note}`;
  });
}

async function phaseEngine(ctx) {
  const engineExe = path.join(ROOT, 'engine', 'build', 'FileUpdateCore.exe');
  const serviceExe = path.join(ROOT, 'engine', 'build', 'FileUpdateService.exe');
  const detected = ctx.detect || {};
  const serviceRunning = Boolean(detected.service && detected.service.installed && detected.service.running);

  const suites = [
    ['engine.core', 'test-engine.js', 300000, '核心引擎：目录/原地/压缩包/监控/断点'],
    ['engine.edge', 'test-edge-cases.js', 240000, '边界：空文件/中文/损坏包/长路径/8MB'],
    ['engine.cancel', 'test-cancel.js', 240000, '取消：256MB 原地任务取消与源文件保留'],
    ['engine.restart', 'test-restart-recovery.js', 240000, '重启恢复：active-job 描述符续跑'],
    ['engine.rar', 'test-rar.js', 300000, 'RAR：内置 Rar.exe 与中文内容'],
    ['engine.watch', 'test-watch-resume.js', 240000, '监控：手动任务后自动恢复监控'],
  ];

  if (!fs.existsSync(engineExe)) {
    for (const [id] of suites) {
      await runCheck(ctx, id, 'engine', id, async () => ({
        skip: true,
        detail: `开发引擎不存在：${path.relative(ROOT, engineExe)}（构建中或未编译）`,
      }));
    }
    await runCheck(ctx, 'engine.service', 'engine', '服务管道', async () => ({
      skip: true,
      detail: '开发引擎/服务未构建',
    }));
    return;
  }

  for (const [id, script, timeoutMs, description] of suites) {
    await runCheck(ctx, id, 'engine', description, async () => {
      if (!fs.existsSync(path.join(ROOT, 'scripts', script))) return { skip: true, detail: `脚本缺失：${script}` };
      const run = await runProcess(process.execPath, [path.join(ROOT, 'scripts', script)], {
        cwd: ROOT,
        timeoutMs: Math.round(timeoutMs * ctx.cfg.timeoutScale),
        logFile: path.join(ctx.runDir, 'logs', script.replace(/\.js$/, '.log')),
        logHeader: script,
      });
      addEvidence(ctx, path.join(ctx.runDir, 'logs', script.replace(/\.js$/, '.log')), 'log', description);
      assert(!run.timedOut, `${script} 超时`);
      assert(run.code === 0, `${script} 失败：${(run.stderr || run.stdout).split('\n').slice(-6).join(' / ')}`);
      const tail = (run.stdout || '').trim().split('\n').filter(Boolean).slice(-2).join('；');
      return tail || `${script} 通过`;
    });
  }

  await runCheck(ctx, 'engine.service', 'engine', '服务进程与命名管道', async () => {
    if (serviceRunning) return { skip: true, detail: '已安装服务占用 FileUpdateControl 管道，跳过独立服务测试' };
    if (!fs.existsSync(serviceExe)) return { skip: true, detail: 'FileUpdateService.exe 未构建' };
    const run = await runProcess(process.execPath, [path.join(ROOT, 'scripts', 'test-service.js')], {
      cwd: ROOT,
      timeoutMs: 240000,
      logFile: path.join(ctx.runDir, 'logs', 'test-service.log'),
      logHeader: 'test-service.js',
    });
    addEvidence(ctx, path.join(ctx.runDir, 'logs', 'test-service.log'), 'log', '服务管道');
    assert(!run.timedOut, 'test-service.js 超时');
    assert(run.code === 0, `test-service.js 失败：${(run.stderr || run.stdout).split('\n').slice(-6).join(' / ')}`);
    return '服务管道连接、监控、停止通过';
  });
}

async function phaseCleanup(ctx) {
  await runCheck(ctx, 'cleanup.run', 'cleanup', '进程/临时文件/测试配置清理', async () => {
    await stopApp(ctx);
    const notes = [];
    if (ctx.configChanged && ctx.configBefore && ctx.appInfo && ctx.appInfo.dataDir) {
      const configPath = path.join(ctx.appInfo.dataDir, 'config.json');
      if (fs.existsSync(configPath) || fs.existsSync(ctx.appInfo.dataDir)) {
        try {
          ensureDir(ctx.appInfo.dataDir);
          writeJson(configPath, ctx.configBefore);
          notes.push('已恢复测试前进程配置');
        } catch (error) {
          notes.push(`配置恢复失败：${error.message}`);
        }
      }
    }
    if (ctx.cfg.cleanupPortableData && ctx.portableDataDir && !ctx.portableDataExisted) {
      removeDir(ctx.portableDataDir);
      notes.push('已清理本次创建的便携版数据目录');
    }
    if (!ctx.cfg.keepWork) removeDir(ctx.tmpDir);
    // 便携版回归会在 HKCU 注册 FileUpdate/FileUpdatePortable 菜单，指向
    // .work 解包目录或 dist 便携 exe；测试结束必须清掉，否则会覆盖已安装
    // MSI 的 HKLM 菜单（表现为右键菜单不可用/图标错误）。
    if (ctx.cfg.packageType === 'portable' || ctx.cfg.packageType === 'portable-folder') {
      for (const key of [
        'HKCU\\Software\\Classes\\Directory\\shell\\FileUpdate',
        'HKCU\\Software\\Classes\\*\\shell\\FileUpdate',
        'HKCU\\Software\\Classes\\Directory\\shell\\FileUpdatePortable',
        'HKCU\\Software\\Classes\\*\\shell\\FileUpdatePortable',
      ]) {
        try { spawnSync('reg.exe', ['delete', key, '/f'], { windowsHide: true }); } catch { /* ignore */ }
      }
      notes.push('已清理便携版写入的 HKCU 右键菜单');
    }
    notes.push('已停止本次启动的进程并清理临时解包目录');
    return notes.join('；');
  });
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function readRuns(version, evidenceRoot) {
  const base = path.join(evidenceRoot || path.join(ROOT, 'test', 'regression'), version);
  const runs = [];
  if (!fs.existsSync(base)) return runs;
  for (const pkgDir of fs.readdirSync(base, { withFileTypes: true })) {
    if (!pkgDir.isDirectory()) continue;
    const pkgPath = path.join(base, pkgDir.name);
    for (const runDir of fs.readdirSync(pkgPath, { withFileTypes: true })) {
      if (!runDir.isDirectory()) continue;
      const file = path.join(pkgPath, runDir.name, 'run.json');
      if (!fs.existsSync(file)) continue;
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (String(data.version) !== String(version)) continue;
        if (!['execute', 'static'].includes(data.mode)) continue;
        runs.push({ file, data });
      } catch {
        /* ignore broken run */
      }
    }
  }
  return runs;
}

function latestPerPackage(runs) {
  const map = new Map();
  for (const run of runs) {
    const key = run.data.package || 'unknown';
    const current = map.get(key);
    if (!current) {
      map.set(key, run);
      continue;
    }
    const currentExecute = current.data.mode === 'execute';
    const nextExecute = run.data.mode === 'execute';
    if (nextExecute && !currentExecute) {
      map.set(key, run);
      continue;
    }
    if (nextExecute === currentExecute && String(run.data.startedAt) > String(current.data.startedAt)) {
      map.set(key, run);
    }
  }
  return [...map.values()].sort((left, right) => String(left.data.package).localeCompare(String(right.data.package)));
}

function mdEscape(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, '<br>');
}

function evidenceLinks(record, reportPath) {
  const items = asArray(record.evidence)
    .filter((item) => item && typeof item.path === 'string' && item.path);
  if (!items.length) return '';
  return items
    .map((item) => {
      const abs = path.resolve(ROOT, item.path);
      const rel = path.relative(path.dirname(reportPath), abs).replace(/\\/g, '/');
      const label = item.kind === 'image' ? '截图' : item.kind === 'json' ? 'JSON' : item.kind === 'log' ? '日志' : '文件';
      return `[${label}](<${rel}>)`;
    })
    .join(' ');
}

function summarize(checks) {
  return {
    total: checks.length,
    pass: checks.filter((item) => item.status === 'pass').length,
    fail: checks.filter((item) => item.status === 'fail').length,
    skip: checks.filter((item) => item.status === 'skip').length,
  };
}

function verdict(summary) {
  if (!summary.total) return '未执行';
  if (summary.fail > 0) return '未通过';
  if (summary.skip > 0) return '通过（有跳过）';
  return '通过';
}

function generateMarkdown(ctx, mode) {
  const { cfg } = ctx;
  const version = cfg.version;
  const reportPath = cfg.reportPath;
  const runs = readRuns(version, cfg.evidenceRoot);
  const groups = latestPerPackage(runs);
  const now = new Date().toISOString();
  const lines = [];
  lines.push(`# FileUpdate ${version} 回归执行结果`);
  lines.push('');
  lines.push(`- 生成时间：${now}`);
  lines.push('- 生成方式：`node scripts/run-regression.js`（本文件由脚本生成，重新执行会覆盖手工编辑）');
  lines.push(`- 目标版本：${version}`);
  lines.push(`- 证据目录：\`test/regression/${version}/\`（gitignored，JSON/日志/截图）`);
  lines.push(`- 缺口矩阵：[\`docs/测试/回归缺口测试矩阵-${version}.md\`](../测试/回归缺口测试矩阵-${version}.md)`);
  lines.push('');

  if (!groups.length) {
    lines.push('## 一、结论');
    lines.push('');
    lines.push('```text');
    lines.push('未执行任何安装包回归。');
    lines.push('```');
    lines.push('');
    lines.push('本次为计划/静态模式：未安装、未卸载、未运行 UI/Web/引擎套件。');
    lines.push('构建完成后，按 `docs/测试/自动化回归执行说明.md` 执行：');
    lines.push('');
    lines.push('```powershell');
    lines.push(`node scripts/run-regression.js --package msi --exe dist\\FileUpdate-${version}-x64.msi --yes`);
    lines.push(`node scripts/run-regression.js --package nsis --exe dist\\FileUpdate-Setup-${version}-x64.exe --yes`);
    lines.push(`node scripts/run-regression.js --package portable --exe dist\\FileUpdate-Portable-${version}.exe --yes`);
    lines.push(`node scripts/run-regression.js --package portable-folder --exe dist\\FileUpdate-Portable-${version}-Folder.zip --yes`);
    lines.push('```');
    lines.push('');
    lines.push('## 二、计划覆盖');
    lines.push('');
    lines.push('| 包类型 | 安装方式 | 计划阶段 |');
    lines.push('|---|---|---|');
    for (const [key, label] of Object.entries(PACKAGE_LABELS)) {
      const install = key === 'msi' ? 'msiexec /i /qn' : key === 'nsis' ? 'Setup.exe /S' : '无需安装';
      const phases = key === 'msi' || key === 'nsis'
        ? ['静态预检', '本机复位', '安装', '安装后校验', '证书信任', 'Windows 服务', '右键菜单', '启动与 CDP', 'UI 页面/动作', 'Web API', 'L1 引擎套件', '卸载', '清理与残留']
        : ['静态预检', '复位（可选）', '启动与 CDP', '证书信任', '右键菜单', 'UI 页面/动作', 'Web API', 'L1 引擎套件', '清理与残留'];
      lines.push(`| ${label} | ${install} | ${phases.join(' / ')} |`);
    }
    lines.push('');
    lines.push('## 三、阶段与检查项');
    lines.push('');
    lines.push('| 阶段 | 内容 |');
    lines.push('|---|---|');
    for (const [phase, description] of PLAN_STEPS) {
      const label = (PHASE_ORDER.find(([key]) => key === phase) || [phase, phase])[1];
      lines.push(`| ${label} | ${mdEscape(description)} |`);
    }
    lines.push('');
    lines.push('## 四、未执行原因');
    lines.push('');
    lines.push('```text');
    lines.push('1. 生成本报告时，dist 中未发现目标版本的安装包产物。');
    lines.push('2. 为避免与并行构建/其它代理冲突，本文件生成时未执行安装、卸载或用户界面操作。');
    lines.push('3. 安装/卸载需要管理员权限与 --yes 明确授权。');
    lines.push('```');
    lines.push('');
    lines.push('> 说明：1.0.20 的历史产物只做了只读静态探针（内嵌 exe 签名），不作为 1.0.22 的通过证据。');
    lines.push('');
  } else {
    const allChecks = groups.flatMap((group) => asArray(group.data.checks));
    const aggregate = summarize(allChecks);
    lines.push('## 一、结论汇总');
    lines.push('');
    lines.push(`- 总体：**${verdict(aggregate)}**（通过 ${aggregate.pass} / 失败 ${aggregate.fail} / 跳过 ${aggregate.skip}）`);
    lines.push('');
    lines.push('| 包类型 | 结论 | 通过 | 失败 | 跳过 | 执行时间 | 产物 |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const group of groups) {
      const data = group.data;
      const summary = data.summary || summarize(asArray(data.checks));
      const artifact = data.artifact && data.artifact.path ? path.basename(data.artifact.path) : '—';
      lines.push(`| ${PACKAGE_LABELS[data.package] || data.package} | ${verdict(summary)} | ${summary.pass} | ${summary.fail} | ${summary.skip} | ${mdEscape(data.startedAt)} | ${mdEscape(artifact)} |`);
    }
    lines.push('');

    const failures = groups.flatMap((group) => asArray(group.data.checks)
      .filter((check) => check.status === 'fail')
      .map((check) => ({ pkg: group.data.package, check })));
    lines.push('## 二、失败项');
    lines.push('');
    if (!failures.length) {
      lines.push('无。');
    } else {
      lines.push('| 包 | 检查项 | 说明 |');
      lines.push('|---|---|---|');
      for (const item of failures) {
        lines.push(`| ${PACKAGE_LABELS[item.pkg] || item.pkg} | ${mdEscape(item.check.id)} ${mdEscape(item.check.name)} | ${mdEscape(item.check.detail)} |`);
      }
    }
    lines.push('');

    lines.push('## 三、跳过项');
    lines.push('');
    const skips = groups.flatMap((group) => asArray(group.data.checks)
      .filter((check) => check.status === 'skip')
      .map((check) => ({ pkg: group.data.package, check })));
    if (!skips.length) {
      lines.push('无。');
    } else {
      lines.push('| 包 | 检查项 | 原因 |');
      lines.push('|---|---|---|');
      for (const item of skips) {
        lines.push(`| ${PACKAGE_LABELS[item.pkg] || item.pkg} | ${mdEscape(item.check.id)} ${mdEscape(item.check.name)} | ${mdEscape(item.check.detail)} |`);
      }
    }
    lines.push('');

    lines.push('## 四、各包明细');
    lines.push('');
    for (const group of groups) {
      const data = group.data;
      const summary = data.summary || summarize(asArray(data.checks));
      lines.push(`### ${PACKAGE_LABELS[data.package] || data.package}（${verdict(summary)}）`);
      lines.push('');
      lines.push(`- Run ID：\`${data.runId}\``);
      lines.push(`- 模式：${data.mode === 'static' ? '仅静态预检' : '完整执行'}`);
      lines.push(`- 产物：\`${data.artifact && data.artifact.path ? data.artifact.path : '—'}\``);
      if (data.artifact && data.artifact.sha256) lines.push(`- SHA-256：\`${data.artifact.sha256}\``);
      lines.push(`- 安装目录：\`${data.installDir || '—'}\``);
      lines.push(`- 主机/用户：${mdEscape(data.environment && data.environment.host)} / ${mdEscape(data.environment && data.environment.user)}，管理员=${Boolean(data.environment && data.environment.elevated)}`);
      lines.push('');
      lines.push('| ID | 阶段 | 检查项 | 结果 | 说明 | 证据 |');
      lines.push('|---|---|---|---|---|---|');
      for (const check of asArray(data.checks)) {
        const status = check.status === 'pass' ? 'PASS' : check.status === 'fail' ? 'FAIL' : 'SKIP';
        lines.push(`| ${mdEscape(check.id)} | ${mdEscape(check.phase)} | ${mdEscape(check.name)} | ${status} | ${mdEscape(check.detail)} | ${evidenceLinks(check, reportPath)} |`);
      }
      lines.push('');
    }
  }

  lines.push('## 五、未被本编排器覆盖的项');
  lines.push('');
  lines.push('以下场景仍按缺口矩阵手工执行，不纳入单次自动回归：');
  lines.push('');
  lines.push('- 磁盘满（minFreeSpaceMb 预检与真实小容量卷）');
  lines.push('- 断网/半断网（更新检查、局域网 Web、证书下载）');
  lines.push('- 嵌套损坏压缩包（zip 内损坏 zip/rar/7z）');
  lines.push('- 权限异常（标准用户、Program Files 只读、ACL 拒绝）');
  lines.push('- 24 小时稳定性（RSS/句柄/任务历史/服务重启）');
  lines.push('');
  lines.push('详见 `docs/测试/回归缺口测试矩阵-' + version + '.md`。');
  lines.push('');

  ensureDir(path.dirname(reportPath));
  fs.writeFileSync(reportPath, `${lines.join('\n')}\n`, 'utf8');
  return reportPath;
}

// ---------------------------------------------------------------------------
// Finalize / plan
// ---------------------------------------------------------------------------

function sanitizeArgv(argv) {
  const result = [];
  for (let index = 0; index < argv.length; index += 1) {
    const item = String(argv[index]);
    result.push(item);
    if (/^--(web-token|expected-thumbprint)$/i.test(item) && index + 1 < argv.length) {
      result.push('***');
      index += 1;
    }
  }
  return result;
}

function writeRun(ctx, mode) {
  const summary = summarize(ctx.checks);
  const run = {
    schema: HARNESS_SCHEMA,
    harness: 'scripts/run-regression.js',
    runId: ctx.runId,
    mode,
    version: ctx.cfg.version,
    package: ctx.cfg.packageType,
    startedAt: ctx.startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.max(0, Date.now() - new Date(ctx.startedAt).getTime()),
    commandLine: sanitizeArgv(process.argv.slice(2)),
    environment: {
      host: os.hostname(),
      user: process.env.USERNAME || '',
      platform: process.platform,
      node: process.versions.node,
      elevated: Boolean(ctx.detect && ctx.detect.elevated),
    },
    expectedThumbprint: ctx.cfg.expectedThumbprint,
    artifact: {
      path: ctx.artifact.path ? path.relative(ROOT, ctx.artifact.path) : '',
      size: ctx.artifact.size,
      sha256: ctx.artifact.sha256,
    },
    installDir: ctx.installDir,
    appInfo: redact(ctx.appInfo),
    checks: ctx.checks,
    evidence: ctx.evidence,
    summary,
    unexecuted: ctx.checks.filter((check) => check.status === 'skip').map((check) => ({ id: check.id, detail: check.detail })),
  };
  const file = path.join(ctx.runDir, 'run.json');
  writeJson(file, run);
  return { file, run };
}

async function finalize(ctx, mode) {
  const { file, run } = writeRun(ctx, mode);
  if (!ctx.cfg.noReport) {
    const report = generateMarkdown(ctx, mode);
    console.log(`\n报告：${path.relative(ROOT, report)}`);
  }
  const summary = run.summary;
  console.log(`证据：${path.relative(ROOT, file)}`);
  console.log(`结果：通过 ${summary.pass}，失败 ${summary.fail}，跳过 ${summary.skip}`);
  console.log(`结论：${verdict(summary)}`);
  return run;
}

function printPlan(ctx) {
  console.log(`FileUpdate ${ctx.cfg.version} 回归编排计划（未执行）`);
  console.log('可覆盖包类型：MSI / NSIS 安装版 / 单文件便携版 / 文件夹便携版');
  for (const [phase, description] of PLAN_STEPS) {
    console.log(`- ${phase.padEnd(10)} ${description}`);
  }
  console.log('\n执行示例：');
  console.log(`  node scripts/run-regression.js --package msi --exe dist\\FileUpdate-${ctx.cfg.version}-x64.msi --yes`);
}

async function main() {
  const cfg = buildConfig();
  if (cfg.packageType && !cfg.planOnly && !cfg.staticOnly && !cfg.yes) {
    console.log('未提供 --yes：仅执行静态预检，不安装/卸载/启动应用。');
    cfg.staticOnly = true;
  }
  const ctx = createContext(cfg);
  ctx.installDir = expectedInstallDir(ctx);
  ctx.ps = createPsBridge(ctx);

  if (cfg.renderOnly) {
    const report = generateMarkdown(ctx, 'render');
    console.log(`已从 ${path.relative(ROOT, cfg.evidenceRoot)}/${cfg.version} 的 JSON 证据重新生成报告：${path.relative(ROOT, report)}`);
    removeDir(ctx.tmpDir);
    return;
  }

  if (cfg.planOnly) {
    printPlan(ctx);
    if (!cfg.noReport) {
      const report = generateMarkdown(ctx, 'plan');
      console.log(`\n计划报告：${path.relative(ROOT, report)}`);
    }
    // 计划模式也保留一份 JSON，但不参与正式报告汇总。
    writeJson(path.join(ctx.runDir, 'plan.json'), {
      schema: HARNESS_SCHEMA,
      mode: 'plan',
      version: cfg.version,
      package: cfg.packageType,
      createdAt: new Date().toISOString(),
      steps: PLAN_STEPS,
    });
    if (!cfg.keepWork) removeDir(ctx.tmpDir);
    return;
  }

  console.log(`FileUpdate ${cfg.version} 回归：${PACKAGE_LABELS[cfg.packageType]}（${cfg.staticOnly ? '仅静态预检' : '执行'}）`);
  try {
    await phasePreflight(ctx);
    if (!cfg.staticOnly) {
      await phaseReset(ctx);
      await phaseInstall(ctx);
      await phaseVerify(ctx);
      await phaseLaunch(ctx);
      await phaseCert(ctx);
      await phaseService(ctx);
      await phaseMenu(ctx);
      await phaseUi(ctx);
      await phaseWeb(ctx);
      await phaseUninstall(ctx);
      await phaseEngine(ctx);
      await phaseCleanup(ctx);
    }
  } catch (error) {
    ctx.checks.push({
      id: 'harness.exception',
      phase: 'harness',
      name: '编排器异常',
      status: 'fail',
      detail: String(error && error.message ? error.message : error),
      stack: String(error && error.stack ? error.stack : ''),
      evidence: [],
      startedAt: new Date().toISOString(),
      durationMs: 0,
    });
    console.error('编排器异常：', error);
  } finally {
    await stopApp(ctx).catch(() => {});
  }

  const run = await finalize(ctx, cfg.staticOnly ? 'static' : 'execute');
  if (!cfg.keepWork) removeDir(ctx.tmpDir);
  process.exitCode = run.summary.fail > 0 ? 1 : 0;
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
