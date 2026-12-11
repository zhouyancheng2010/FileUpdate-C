'use strict';

// 更新器回归测试（1.0.22 修复项）：不触碰已安装程序、不弹 UAC、不联网。
// 覆盖：
//   1. 提权助手写入 size + 重试安装不再因缺少 size 失败
//   2. 提权助手提权后复核 SHA-256 / Authenticode / 大小
//   3. minVersion 与降级保护
//   4. UAC 取消清理 pending、安装成功后 _busy 复位
//   5. detectInstallKind 优先级与逐注册表块解析
//   6. 文件夹便携版 ZIP 安全解压 + 包内 FileUpdate.exe 签名固定指纹
//   7. 文件夹便携版下载 → 暂存（不自动替换运行中的 exe）

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, 'test', 'white-box-1.0.22', 'tmp', 'updater-regression');
const PORT = 9594;
const PIN = '61901A0CA21455F60A7A188EEC1E9AB0757788D5';
const MANIFEST_URL = `http://127.0.0.1:${PORT}/update.json`;
process.env.FU_UPDATE_MANIFEST_URL = MANIFEST_URL;
process.env.FU_UPDATE_ALLOW_INSECURE = '1';

const updater = require('../src/main/updater');

// ---------------------------------------------------------------- test harness
let passed = 0;
const failures = [];
function assert(condition, message) {
  if (!condition) throw new Error(message || 'assertion failed');
}
function assertEq(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message || 'assertEq failed'}: actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
  }
}
async function test(name, fn) {
  try {
    const detail = await fn();
    passed += 1;
    console.log(`PASS  ${name}${detail ? `\n      -> ${detail}` : ''}`);
    return true;
  } catch (error) {
    failures.push({ name, error });
    console.log(`FAIL  ${name}\n      -> ${error.message}`);
    return false;
  }
}

// ---------------------------------------------------------------- zip helpers
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value;
  }
  return table;
})();

function crc32(buffer) {
  let value = ~0;
  for (const byte of buffer) value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  return ~value >>> 0;
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8');
    const method = entry.method === 8 ? 8 : 0;
    const payload = method === 8 ? zlib.deflateRawSync(data) : data;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + payload.length;
  }
  const centralBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuffer, eocd]);
}

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

// ---------------------------------------------------------------- fixtures
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
const DATA_DIR = path.join(TMP, 'data');
const HELPER_DIR = path.join(TMP, 'helper');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(HELPER_DIR, { recursive: true });

const FOLDER_ZIP = path.join(TMP, 'folder.zip');
const EMBEDDED_EXE = Buffer.from('MZ-fake-fileupdate-exe-for-regression', 'utf8');
const FTRAP_ZIP = path.join(TMP, 'traversal.zip');
const FOLDER_ZIP_BYTES = buildZip([
  { name: 'FileUpdate.exe', data: EMBEDDED_EXE, method: 8 },
  { name: 'FileUpdatePortable.exe', data: Buffer.from('launcher'), method: 8 },
  { name: 'resources\\app.asar', data: Buffer.from('asar'), method: 0 },
  { name: 'FileUpdate-Data\\config.json', data: Buffer.from('{"keep":true}'), method: 8 },
  { name: '使用说明.txt', data: Buffer.from('folder portable'), method: 8 },
]);
fs.writeFileSync(FOLDER_ZIP, FOLDER_ZIP_BYTES);
fs.writeFileSync(FTRAP_ZIP, buildZip([
  { name: 'FileUpdate.exe', data: EMBEDDED_EXE, method: 8 },
  { name: '..\\..\\evil.txt', data: Buffer.from('evil'), method: 0 },
]));

const fakeApp = { isPackaged: true, getVersion: () => '1.0.22' };

function makeManager(overrides = {}) {
  return new updater.UpdateManager({
    app: fakeApp,
    dataDir: DATA_DIR,
    installRoot: 'C:\\Program Files\\FileUpdate',
    allowInsecureHttp: true,
    detectKind: async () => 'msi',
    prepareHelper: async () => ({ dir: HELPER_DIR, hardened: true, fallback: false }),
    ...overrides,
  });
}

function setReadyInstaller(manager, installerBytes = EMBEDDED_EXE, kind = 'msi', version = '1.0.23') {
  const installerPath = path.join(DATA_DIR, 'updates', `${kind}-${version}.bin`);
  fs.mkdirSync(path.dirname(installerPath), { recursive: true });
  fs.writeFileSync(installerPath, installerBytes);
  manager._state = {
    ...manager._state,
    current: '1.0.22',
    latest: version,
    hasUpdate: true,
    kind,
    minVersion: '',
    minVersionError: '',
    asset: {
      kind,
      url: '',
      sha256: sha256(installerBytes),
      size: installerBytes.length,
      filename: path.basename(installerPath),
    },
    installerPath,
    stagedDir: '',
    verified: true,
    canDownload: true,
    canAutoInstall: true,
  };
  return { installerPath, sha256: sha256(installerBytes), size: installerBytes.length };
}

function fakeSignature(filePath, { thumbprint = PIN, status = 'Valid', productVersion = '' } = {}) {
  return {
    status,
    statusMessage: '',
    thumbprint,
    subject: 'CN=FileUpdate Self-Signed',
    notAfter: '',
    productVersion,
  };
}

// ---------------------------------------------------------------- mock server
const serverState = {
  manifest: null,
  folderZip: FOLDER_ZIP_BYTES,
  hits: { manifest: 0, folder: 0 },
};
const server = http.createServer((req, res) => {
  if (req.url === '/update.json') {
    serverState.hits.manifest += 1;
    const body = JSON.stringify(serverState.manifest);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }
  if (req.url === '/folder.zip') {
    serverState.hits.folder += 1;
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': serverState.folderZip.length });
    res.end(serverState.folderZip);
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

function buildManifest(overrides = {}) {
  return {
    version: '1.0.23',
    channel: 'stable',
    minVersion: '1.0.0',
    publishedAt: '2026-12-10T00:00:00Z',
    notes: 'regression',
    certificateThumbprint: PIN,
    assets: {
      msi: {
        url: `http://127.0.0.1:${PORT}/folder.zip`,
        sha256: sha256(EMBEDDED_EXE),
        size: EMBEDDED_EXE.length,
      },
    },
    ...overrides,
  };
}

async function main() {
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

  // ---------------------------------------------------------------- 1. helper result + retry
  await test('提权助手结果包含 size，且安装前复核 SHA-256 / Authenticode / 大小', async () => {
    const script = updater.buildApplyScript({
      version: '1.0.23', fromVersion: '1.0.22', kind: 'msi',
      assetPath: 'C:\\data\\updates\\pkg.msi', installRoot: 'C:\\Program Files\\FileUpdate',
      dataDir: 'C:\\Program Files\\FileUpdate\\data',
      updatesDir: 'C:\\Program Files\\FileUpdate\\data\\updates',
      appPid: 1234, resultPath: 'C:\\data\\updates\\last-update.json',
      handshakePath: 'C:\\data\\updates\\h.json', pendingPath: 'C:\\data\\updates\\pending.json',
      logPath: 'C:\\data\\updates\\a.log', msiLog: 'C:\\data\\updates\\a.msi.log',
      serviceName: 'FileUpdateService', sha256: 'c'.repeat(64), size: 12345,
    });
    assert(/size = \$Size/.test(script), '结果 JSON 未写入 size');
    assert(/\$ExpectedSize = 12345/.test(script), '未写入期望大小');
    assert(/\$ExpectedThumbprint = '61901A0CA21455F60A7A188EEC1E9AB0757788D5'/.test(script), '未写入固定指纹');
    assert(/Get-FileHash/.test(script), '提权助手未复核 SHA-256');
    assert(/Get-AuthenticodeSignature/.test(script), '提权助手未复核 Authenticode');
    assert(/S-1-5-32-544/.test(script) === false, '脚本不应包含 ACL 逻辑');
    const hashIndex = script.indexOf('Get-FileHash');
    const msiIndex = script.indexOf('msi-start');
    assert(hashIndex > 0 && msiIndex > hashIndex, '复核必须发生在安装之前');
    return `script=${script.length}B, Get-FileHash@${hashIndex} < msi-start@${msiIndex}`;
  });

  await test('resultStatus 保留 size，重试不再因缺少 size 被拒', async () => {
    const status = updater.resultStatus({ ok: false, exitCode: 1603, size: 4096, sha256: 'a'.repeat(64) });
    assertEq(status.size, 4096);

    const manager = makeManager({
      verifySignature: async (file) => fakeSignature(file),
      launchHelper: async () => ({ ok: false, cancelled: true, error: '已取消管理员授权，更新未安装' }),
    });
    const fixture = setReadyInstaller(manager);
    fs.writeFileSync(path.join(DATA_DIR, 'updates', 'last-update.json'), JSON.stringify({
      ok: false,
      installed: false,
      kind: 'msi',
      fromVersion: '1.0.22',
      targetVersion: '1.0.23',
      installerPath: fixture.installerPath,
      sha256: fixture.sha256,
      size: fixture.size,
      exitCode: 1603,
    }), 'utf8');
    manager._lastResult = null;
    // 提权助手返回“取消”，只验证重试已通过 size/SHA/签名三重校验。
    const retry = await manager.retryInstall();
    assert(retry, 'retryInstall 未返回结果');
    assert(!/未记录完整校验信息/.test(String(retry.error || '')), `仍因缺少 size 失败: ${retry.error}`);
    assertEq(manager.getStatus().phase, 'ready');
    assertEq(manager.getStatus().busy, false);
    assert(!fs.existsSync(manager.pendingPath), 'UAC 取消后 pending-update.json 未清理');
    return `retry -> ${retry.error}`;
  });

  await test('retryInstall 拒绝降级（目标版本 <= 当前版本）', async () => {
    const manager = makeManager();
    const fixture = setReadyInstaller(manager);
    fs.writeFileSync(path.join(DATA_DIR, 'updates', 'last-update.json'), JSON.stringify({
      ok: false, kind: 'msi', targetVersion: '1.0.22',
      installerPath: fixture.installerPath, sha256: fixture.sha256, size: fixture.size,
    }), 'utf8');
    manager._lastResult = null;
    const retry = await manager.retryInstall();
    assertEq(retry.ok, false);
    assert(/降级/.test(retry.error), retry.error);
    return retry.error;
  });

  // ---------------------------------------------------------------- 2. minVersion
  await test('parseManifest / check 遵守 minVersion，低版本降为手动下载', async () => {
    const blocked = updater.parseManifest(buildManifest({ minVersion: '1.0.30' }), 'msi', {
      currentVersion: '1.0.22', allowInsecureHttp: true,
    });
    assertEq(blocked.canDownload, false);
    assert(/最低版本/.test(blocked.minVersionError), blocked.minVersionError);
    const allowed = updater.parseManifest(buildManifest({ minVersion: '1.0.0' }), 'msi', {
      currentVersion: '1.0.22', allowInsecureHttp: true,
    });
    assertEq(allowed.canDownload, true);
    assertEq(allowed.minVersionError, '');

    serverState.manifest = buildManifest({ minVersion: '99.0.0' });
    const manager = makeManager();
    const status = await manager.check();
    assertEq(status.ok, true, status.error);
    assertEq(status.hasUpdate, true);
    assertEq(status.canDownload, false);
    assertEq(status.manualOnly, true);
    assert(/最低版本/.test(status.warning), status.warning);
    return status.warning;
  });

  await test('install 拒绝安装不高于当前版本的目标', async () => {
    const manager = makeManager();
    setReadyInstaller(manager, EMBEDDED_EXE, 'msi', '1.0.22');
    const result = await manager.install();
    assertEq(result.ok, false);
    assert(/降级/.test(result.error), result.error);
    assertEq(result.busy, false);
    return result.error;
  });

  // ---------------------------------------------------------------- 3. detectInstallKind
  await test('detectInstallKind 优先级：便携 > NSIS > MSI 注册 > unknown', async () => {
    const roots = path.join(TMP, 'kinds');
    const folderRoot = path.join(roots, 'folder-portable');
    const launcherRoot = path.join(roots, 'launcher-only');
    const nsisRoot = path.join(roots, 'nsis');
    const unknownRoot = path.join(roots, 'unknown');
    for (const dir of [folderRoot, launcherRoot, nsisRoot, unknownRoot]) fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(folderRoot, 'FileUpdate-Data'), { recursive: true });
    fs.writeFileSync(path.join(launcherRoot, 'FileUpdatePortable.exe'), '');
    fs.writeFileSync(path.join(nsisRoot, 'Uninstall FileUpdate.exe'), '');
    const alwaysMsi = async () => true;
    const neverMsi = async () => false;

    assertEq(await updater.detectInstallKind({ app: fakeApp, installRoot: folderRoot, probeMsi: alwaysMsi }), 'portableFolder');
    assertEq(await updater.detectInstallKind({ app: fakeApp, installRoot: launcherRoot, probeMsi: alwaysMsi }), 'portableFolder');
    assertEq(await updater.detectInstallKind({ app: fakeApp, installRoot: nsisRoot, probeMsi: alwaysMsi }), 'nsis');
    assertEq(await updater.detectInstallKind({ app: fakeApp, installRoot: unknownRoot, probeMsi: alwaysMsi }), 'msi');
    assertEq(await updater.detectInstallKind({ app: fakeApp, installRoot: unknownRoot, probeMsi: neverMsi }), 'unknown');
    assertEq(await updater.detectInstallKind({ app: fakeApp, installRoot: unknownRoot, portable: true, probeMsi: alwaysMsi }), 'portable');
    assertEq(await updater.detectInstallKind({ app: { isPackaged: false }, installRoot: folderRoot }), 'development');
    return 'folder-portable/launcher -> portableFolder; nsis -> nsis; registered -> msi; else unknown';
  });

  await test('逐注册表块解析：0x0 条目不再否定整个根键，位置不匹配不算 MSI', async () => {
    const output = [
      '',
      'HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\FileUpdateNSIS',
      '    DisplayName    REG_SZ    FileUpdate',
      '    DisplayVersion    REG_SZ    1.0.20',
      '    WindowsInstaller    REG_DWORD    0x0',
      '    InstallLocation    REG_SZ    D:\\Portable\\FileUpdate',
      '',
      'HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{GUID}',
      '    DisplayName    REG_SZ    FileUpdate',
      '    DisplayVersion    REG_SZ    1.0.22.0',
      '    WindowsInstaller    REG_DWORD    0x1',
      '    InstallLocation    REG_SZ',
      '    DisplayIcon    REG_SZ    D:\\Program Files\\FileUpdate\\FileUpdate.exe',
      '',
    ].join('\r\n');

    const matching = updater.parseMsiUninstallRecords(output, 'D:\\Program Files\\FileUpdate');
    assertEq(matching.length, 1);
    const other = updater.parseMsiUninstallRecords(output, 'C:\\Temp\\portable');
    assertEq(other.length, 0, '位置不匹配的注册项不应算作当前安装');
    const noLocation = updater.parseMsiUninstallRecords(output.replace(/^.*DisplayIcon.*\r?\n/m, ''), 'C:\\Temp\\portable');
    assertEq(noLocation.length, 0, '无位置字段 + 非 Program Files 不应算 MSI');
    const programFilesFallback = updater.parseMsiUninstallRecords(
      output.replace(/^.*DisplayIcon.*\r?\n/m, ''),
      'C:\\Program Files\\FileUpdate',
    );
    assertEq(programFilesFallback.length, 1, 'Program Files 下应保留保守回退');
    return 'NSIS 0x0 ignored; mismatched location ignored; Program Files fallback kept';
  });

  // ---------------------------------------------------------------- 4. zip safety
  await test('文件夹便携包安全解压：跳过 FileUpdate-Data、拒绝目录穿越', async () => {
    const dest = path.join(TMP, 'extract-ok');
    const info = await updater.extractZipSafely(FOLDER_ZIP, dest, { preserveTopLevel: ['FileUpdate-Data'] });
    assertEq(info.extracted, 4);
    assertEq(info.skipped, 1);
    assert(fs.existsSync(path.join(dest, 'FileUpdate.exe')), '缺少 FileUpdate.exe');
    assert(fs.existsSync(path.join(dest, 'resources', 'app.asar')), '子目录未解压');
    assert(!fs.existsSync(path.join(dest, 'FileUpdate-Data')), 'FileUpdate-Data 不应被写入暂存目录');

    const evilDest = path.join(TMP, 'extract-evil');
    let rejected = false;
    try {
      await updater.extractZipSafely(FTRAP_ZIP, evilDest);
    } catch (error) {
      rejected = /穿越/.test(String(error.message));
    }
    assert(rejected, '目录穿越 ZIP 未被拒绝');
    assert(!fs.existsSync(path.join(TMP, 'evil.txt')), '穿越文件被写到暂存目录之外');
    return `extracted=${info.extracted}, skipped=${info.skipped}`;
  });

  // ---------------------------------------------------------------- 5. staging + signature
  await test('文件夹便携：包内 FileUpdate.exe 固定指纹校验通过后暂存，不自动替换', async () => {
    const manager = makeManager({
      verifySignature: async (file) => (path.basename(file).toLowerCase() === 'fileupdate.exe'
        ? fakeSignature(file, { productVersion: '1.0.23.0' })
        : fakeSignature(file, { status: 'NotSigned', thumbprint: '' })),
    });
    const staged = await manager._stagePortableFolder(FOLDER_ZIP, '1.0.23');
    assert(fs.existsSync(path.join(staged.stagedDir, 'FileUpdate.exe')), '暂存目录缺少 FileUpdate.exe');
    assert(!fs.existsSync(path.join(staged.stagedDir, 'FileUpdate-Data')), '暂存目录不应包含 FileUpdate-Data');
    assertEq(staged.signature.ok, true);
    assertEq(staged.zipSignature.ok, false);
    assert(/portable-1\.0\.23-/.test(path.basename(staged.stagedDir)), staged.stagedDir);
    return `stagedDir=${path.basename(staged.stagedDir)}, embedded=${staged.embeddedSignature.status}`;
  });

  await test('文件夹便携：包内签名不匹配时拒绝并清理暂存目录', async () => {
    const manager = makeManager({
      verifySignature: async (file) => (path.basename(file).toLowerCase() === 'fileupdate.exe'
        ? fakeSignature(file, { thumbprint: 'F'.repeat(40), productVersion: '1.0.23.0' })
        : fakeSignature(file, { status: 'NotSigned', thumbprint: '' })),
    });
    let rejected = false;
    const before = fs.readdirSync(manager.updatesDir).filter((name) => name.startsWith('portable-')).length;
    try {
      await manager._stagePortableFolder(FOLDER_ZIP, '1.0.23');
    } catch (error) {
      rejected = /签名/.test(String(error.message));
    }
    assert(rejected, '未签名/指纹不匹配的文件夹便携包未被拒绝');
    const after = fs.readdirSync(manager.updatesDir).filter((name) => name.startsWith('portable-')).length;
    assertEq(after, before, '失败后残留暂存目录');
    return 'rejected + staging cleaned';
  });

  await test('文件夹便携：包内版本低于清单版本时拒绝', async () => {
    const manager = makeManager({
      verifySignature: async (file) => (path.basename(file).toLowerCase() === 'fileupdate.exe'
        ? fakeSignature(file, { productVersion: '1.0.22.0' })
        : fakeSignature(file, { status: 'NotSigned', thumbprint: '' })),
    });
    let rejected = false;
    try {
      await manager._stagePortableFolder(FOLDER_ZIP, '1.0.23');
    } catch (error) {
      rejected = /版本/.test(String(error.message));
    }
    assert(rejected, '版本低于清单的包未被拒绝');
    return 'version mismatch rejected';
  });

  await test('文件夹便携下载端到端：detect -> download -> staged（跳过 FileUpdate-Data）', async () => {
    serverState.manifest = buildManifest({
      assets: {
        portableFolder: {
          url: `http://127.0.0.1:${PORT}/folder.zip`,
          sha256: sha256(FOLDER_ZIP_BYTES),
          size: FOLDER_ZIP_BYTES.length,
        },
      },
    });
    const manager = makeManager({
      dataDir: path.join(TMP, 'data-folder'),
      detectKind: async () => 'portableFolder',
      verifySignature: async (file) => (path.basename(file).toLowerCase() === 'fileupdate.exe'
        ? fakeSignature(file, { productVersion: '1.0.23.0' })
        : fakeSignature(file, { status: 'NotSigned', thumbprint: '' })),
    });
    const checked = await manager.check();
    assertEq(checked.kind, 'portableFolder');
    assertEq(checked.canDownload, true);
    assertEq(checked.canAutoInstall, false);
    const downloaded = await manager.download();
    assertEq(downloaded.ok, true, downloaded.error);
    assertEq(downloaded.phase, 'staged');
    assert(downloaded.stagedDir && fs.existsSync(path.join(downloaded.stagedDir, 'FileUpdate.exe')));
    assertEq(downloaded.verified, true);
    assertEq(downloaded.canAutoInstall, false);
    const install = await manager.install();
    assertEq(install.ok, false);
    assert(/不支持自动安装/.test(install.error), install.error);
    return `phase=${downloaded.phase}, staged=${path.basename(downloaded.stagedDir)}, install=${install.error}`;
  });

  // ---------------------------------------------------------------- 6. install/busy/pending
  await test('安装成功后 _busy 复位，助手脚本落在受保护目录', async () => {
    const manager = makeManager({
      launchHelper: async (helperPath, handshakePath) => {
        fs.writeFileSync(handshakePath, JSON.stringify({ pid: 4242, phase: 'waiting-app' }), 'utf8');
        assert(helperPath.startsWith(HELPER_DIR), `助手脚本不在受保护目录: ${helperPath}`);
        return { ok: true, pid: 4242 };
      },
    });
    setReadyInstaller(manager);
    const result = await manager.install();
    assertEq(result.ok, true, result.error);
    assertEq(result.busy, false, '安装成功后 _busy 仍为 true');
    assertEq(result.phase, 'installing');
    assertEq(result.helperPid, 4242);
    assert(fs.existsSync(result.helperPath), '助手脚本未生成');
    assert(!result.helperPath.startsWith(manager.updatesDir), '助手脚本仍写在用户可写的数据目录');
    assert(fs.existsSync(manager.pendingPath), '正常等待退出时应保留 pending');
    return `helper=${path.basename(result.helperPath)}, busy=${result.busy}`;
  });

  await test('UAC 取消：清理 pending、_busy 复位、回到 ready', async () => {
    const manager = makeManager({
      launchHelper: async () => ({ ok: false, cancelled: true, error: '已取消管理员授权，更新未安装' }),
    });
    setReadyInstaller(manager);
    const result = await manager.install();
    assertEq(result.ok, false);
    assertEq(result.cancelled, true);
    assertEq(result.busy, false);
    assertEq(manager.getStatus().phase, 'ready');
    assert(!fs.existsSync(manager.pendingPath), 'UAC 取消后 pending-update.json 未清理');
    return `phase=${manager.getStatus().phase}, pending=${fs.existsSync(manager.pendingPath)}`;
  });

  await test('等待退出超时后恢复可操作状态（不永久 busy）', async () => {
    const manager = makeManager({
      launchHelper: async (helperPath, handshakePath) => {
        fs.writeFileSync(handshakePath, JSON.stringify({ pid: 4243 }), 'utf8');
        return { ok: true, pid: 4243 };
      },
    });
    setReadyInstaller(manager);
    await manager.install();
    assertEq(manager._installWaitingExit, true);
    // 缩短等待阈值后模拟超时复位。
    manager._installStartedAt = Date.now() - 7 * 60 * 1000;
    const checked = await manager.check();
    assertEq(checked.ok, true, checked.error);
    assertEq(manager._installWaitingExit, false);
    assert(!fs.existsSync(manager.pendingPath), '超时复位后 pending 未清理');
    return 'stalled install wait released';
  });

  server.close();
  console.log('');
  console.log(`RESULT  ${passed}/${passed + failures.length} passed`);
  if (failures.length > 0) {
    console.log('FAILED CASES:');
    for (const failure of failures) console.log(`  - ${failure.name}: ${failure.error.message}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((error) => {
  console.error('regression harness crashed:', error);
  try { server.close(); } catch { /* ignore */ }
  process.exit(2);
});
