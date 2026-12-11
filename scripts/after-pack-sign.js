'use strict';

// electron-builder afterSign hook: Authenticode-sign the packaged application
// executable AND the embedded engine binaries before any installer target
// (NSIS, portable, MSI) is built, so every PE that ships inside the installers
// is already signed.
//
// Why "afterSign" and not "afterPack":
// electron-builder rewrites the app executable's resources (icon, version info,
// requestedExecutionLevel, asar integrity) *after* the afterPack hook and right
// before it signs the executable. Signing in afterPack therefore makes that
// rewrite fail with:
//   "Parsing signed executable binary is not allowed by default."
//   (pe-library refuses to edit a signed PE image)
// afterSign runs after electron-builder has finished editing resources and
// before the target installers are produced, which is exactly the required
// order. Do not move this hook back to afterPack.
//
// 1.0.22: also sign resources/engine/*.exe and resources/engine/tools/*.dll so
// the engine shipped in the folder-portable / NSIS / MSI payload is signed.
// Previously only FileUpdate.exe was signed and engine binaries were NotSigned
// (audit item "文件夹便携启动器/内嵌引擎未签名").
//
// Signature verification accepts Valid / UnknownError / NotTrusted when the
// signer thumbprint matches our pinned certificate: the self-signed cert is no
// longer imported into the machine root store by default, so Status is usually
// "UnknownError" even for a correctly signed file. The updater applies the same
// policy (see src/main/updater.js evaluateSignature).

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const CERT_THUMBPRINT = '61901A0CA21455F60A7A188EEC1E9AB0757788D5';
const SIGN_DESCRIPTION = 'FileUpdate';
const SIGN_URL = 'https://github.com/zhouyancheng2010/FileUpdate-C';
const ACCEPTED_STATUS = new Set(['Valid', 'UnknownError', 'NotTrusted']);

// Binaries embedded in the installer payload. java.exe and the service binary
// are required. 7-Zip/RAR helpers are intentionally NOT signed: the engine
// pins their original SHA-256 baseline, so signing would change the hash.
const REQUIRED_ENGINE_BINARIES = [
  path.join('resources', 'engine', 'java.exe'),
  path.join('resources', 'engine', 'service', 'javaw.exe'),
];
const OPTIONAL_ENGINE_BINARIES = [];

// 1.0.23: 归档工具必须保持“原始、未签名”的二进制，其 SHA-256 必须命中引擎
// 内置基线（engine/src/config.cpp）。一旦本脚本/打包脚本给 tools 下的文件签名，
// 哈希就会变化，引擎会拒绝所有归档工具（红队报告 N1），默认安装的 7z/RAR
// 功能不可用。构建期直接硬失败，避免把回归带进发布包。
const TOOL_BASELINES = new Map([
  ['7z.exe', '83967f1b02b43c4efeda302795722c809e0e81b8307de73558d10484d5676a7d'],
  ['Rar.exe', 'f561764bc3e9ed208744321a89a819b562edeaf06e203c02a06976121fda1991'],
  ['7z.dll', '69fd4df057985c40e510e2fac182881c7f85e90aa13ec703f763a8fdb2ce61f8'],
]);

function sha256File(file) {
  return require('crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// 1.0.24: Windows PowerShell 5.1 decodes a UTF-8 PowerShell script that has no
// BOM with the ANSI code page (GB2312 on Chinese Windows). Non-ASCII strings
// are then mangled into syntax errors and the script exits before running a
// single line. That is exactly how the MSI service-install custom action failed
// with 1722 -> 1603 (C:\ProgramData\FileUpdate\logs\install-service.log was
// never created). Every PowerShell script shipped in resources\engine\service
// must therefore be UTF-8 with BOM as soon as it contains non-ASCII text.
const PACKAGED_SERVICE_SCRIPTS = [
  path.join('resources', 'engine', 'service', 'install-service.ps1'),
  path.join('resources', 'engine', 'service', 'uninstall-service.ps1'),
];

function verifyPackagedScriptEncodings(appOutDir) {
  for (const relative of PACKAGED_SERVICE_SCRIPTS) {
    const file = path.join(appOutDir, relative);
    if (!fs.existsSync(file)) {
      throw new Error(`[afterSign] packaged service script not found: ${file}`);
    }
    const bytes = fs.readFileSync(file);
    const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    const nonAscii = bytes.some(byte => byte > 0x7f);
    if (nonAscii && !hasBom) {
      throw new Error(
        `[afterSign] ${relative} is UTF-8 without BOM. Windows PowerShell 5.1 decodes it as ANSI ` +
        'and fails with a parse error before running (MSI returns 1722 -> 1603). ' +
        'Save the build/*.ps1 source as UTF-8 with BOM.'
      );
    }
  }
  console.log(`[afterSign] verified ${PACKAGED_SERVICE_SCRIPTS.length} packaged PowerShell script encoding(s) (UTF-8 BOM)`);
}

function verifyUnsignedArchiveTools(appOutDir) {
  const toolsDir = path.join(appOutDir, 'resources', 'engine', 'tools');
  for (const [name, expected] of TOOL_BASELINES) {
    const file = path.join(toolsDir, name);
    if (!fs.existsSync(file)) {
      throw new Error(`[afterSign] required archive tool not found: ${file}`);
    }
    const actual = sha256File(file);
    if (actual !== expected) {
      throw new Error(
        `[afterSign] archive tool hash mismatch for ${file}: ${actual} (expected ${expected}). ` +
        'Do NOT Authenticode-sign 7z.exe/Rar.exe/7z.dll: the engine pins their original ' +
        'SHA-256 baseline and will refuse to use modified tools.'
      );
    }
  }
  console.log(`[afterSign] verified ${TOOL_BASELINES.size} unsigned archive tool(s) against pinned hashes`);
}

function findSigntool() {
  // Prefer whatever is on PATH so machines with a portable SDK work too.
  try {
    const fromPath = execFileSync('where.exe', ['signtool.exe'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split(/\r?\n/)
      .map(line => line.trim())
      .find(Boolean);
    if (fromPath && fs.existsSync(fromPath)) {
      return fromPath;
    }
  } catch {
    // where.exe exits non-zero when signtool is not on PATH; fall back to the SDK.
  }

  const roots = [
    'C:\\Program Files (x86)\\Windows Kits\\10\\bin',
    'C:\\Program Files\\Windows Kits\\10\\bin',
  ];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const versions = fs
      .readdirSync(root)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const version of versions) {
      const candidate = path.join(root, version, 'x64', 'signtool.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return '';
}

function hasSigningCertificate() {
  try {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `if (@(Get-ChildItem Cert:\\CurrentUser\\My | Where-Object { $_.Thumbprint -eq '${CERT_THUMBPRINT}' }).Count -eq 0) { exit 1 }`,
      ],
      { stdio: 'ignore' }
    );
    return true;
  } catch {
    return false;
  }
}

function verifySignature(file) {
  const literal = file.replace(/'/g, "''");
  const script = [
    `$sig = Get-AuthenticodeSignature -LiteralPath '${literal}'`,
    `if ($null -eq $sig.SignerCertificate) { Write-Error "[afterSign] not signed: ${literal}"; exit 2 }`,
    `if ($sig.SignerCertificate.Thumbprint -ne '${CERT_THUMBPRINT}') { Write-Error "[afterSign] unexpected signer thumbprint for ${literal}: $($sig.SignerCertificate.Thumbprint)"; exit 3 }`,
    `if (@('Valid','UnknownError','NotTrusted') -notcontains [string]$sig.Status) { Write-Error "[afterSign] signature status is $($sig.Status) for ${literal}"; exit 4 }`,
    `Write-Host "[afterSign] verified: status=$($sig.Status) thumbprint=$($sig.SignerCertificate.Thumbprint) file=${literal}"`,
  ].join('; ');
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: 'inherit',
  });
}

function signFile(signtool, file) {
  execFileSync(
    signtool,
    [
      'sign',
      '/fd', 'sha256',
      '/sha1', CERT_THUMBPRINT,
      '/d', SIGN_DESCRIPTION,
      '/du', SIGN_URL,
      file,
    ],
    { stdio: 'inherit' }
  );
  verifySignature(file);
}

exports.default = async function afterSign(context) {
  if (context.electronPlatformName !== 'win32') {
    return;
  }

  const appExe = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.exe`
  );
  if (!fs.existsSync(appExe)) {
    throw new Error(`[afterSign] packaged application executable not found: ${appExe}`);
  }

  // 工具不签名：在签名前后都必须是原始哈希（防止 afterSign/其它脚本误签）。
  verifyUnsignedArchiveTools(context.appOutDir);
  // 随包 PowerShell 脚本必须是 UTF-8 BOM，否则 5.1 会解析失败（见函数注释）。
  verifyPackagedScriptEncodings(context.appOutDir);

  if (!hasSigningCertificate()) {
    const message =
      `[afterSign] certificate ${CERT_THUMBPRINT} not found in Cert:\\CurrentUser\\My; ` +
      'installers will embed unsigned executables';
    if (process.env.FILEUPDATE_REQUIRE_SIGNING === '1') {
      throw new Error(`${message} (FILEUPDATE_REQUIRE_SIGNING=1)`);
    }
    console.warn(`${message}; set FILEUPDATE_REQUIRE_SIGNING=1 to fail the build instead`);
    return;
  }

  const signtool = findSigntool();
  if (!signtool) {
    throw new Error('[afterSign] signtool.exe not found (PATH or Windows Kits); cannot sign the app executable');
  }

  const files = [appExe];
  for (const relative of REQUIRED_ENGINE_BINARIES) {
    const candidate = path.join(context.appOutDir, relative);
    if (!fs.existsSync(candidate)) {
      throw new Error(`[afterSign] required engine binary not found: ${candidate}`);
    }
    files.push(candidate);
  }
  for (const relative of OPTIONAL_ENGINE_BINARIES) {
    const candidate = path.join(context.appOutDir, relative);
    if (fs.existsSync(candidate)) files.push(candidate);
  }

  for (const file of files) {
    signFile(signtool, file);
  }

  // 签名只允许作用于上面列出的引擎二进制；再次确认 tools 没有被误签。
  verifyUnsignedArchiveTools(context.appOutDir);

  console.log(`[afterSign] signed ${files.length} executable(s) before installer targets:`);
  for (const file of files) console.log('  - ' + file);
};
