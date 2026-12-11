'use strict';

// FileUpdate 安装器/卸载器静态验证（不安装、不改注册表、不碰服务）。
//
// 覆盖范围：
//   1. build/service-install.ps1 / service-uninstall.ps1：UTF-8 BOM + PowerShell
//      解析器零错误（中文系统上无 BOM 的 UTF-8 会被当 GBK，直接语法错误）。
//   2. MSI：用 scripts/patch-msi-template.js 的补丁结果（模拟 electron-builder 的
//      EJS 预处理）校验自定义动作：
//        - 没有 "{{"/"}}"/"${" 等会破坏 Target 的序列（1.0.23 P1-1 根因）；
//        - stop/verify 是 Return="check"（不是 Type 98 忽略失败），target ≤ 255；
//        - stop/kill/verify 在 InstallFiles 之前，InstallFileUpdateService 在其后；
//        - 若本机有 electron-builder 缓存的 WiX，会真的编译一个只含这些动作的
//          探针 MSI，并读回 CustomAction / InstallExecuteSequence 表核对。
//   3. NSIS：用 electron-builder 缓存的 makensis 编译包含 build/installer.nsh 的
//      最小探针脚本（打桩 electron-builder 的 define），确认宏语法/参数正确。
//   4. 策略断言：静默卸载 UAC 提升、HKLM 右键菜单、数据保留、-Upgrade -RequireStopped、
//      版本一致性自检、ACL 不再使用 /inheritance:r 等关键点必须存在。
//   5. --selftest：在 %TEMP% 下搭一个临时“安装根”，复现 1.0.23 的空 DACL 现场，
//      运行 install-service.ps1 -SkipService 验证 ACL 修复与 config.json 保全，
//      再验证版本不一致时返回 6、uninstall-service.ps1 -Upgrade -RequireStopped 返回 0。
//
// 用法：
//   node scripts/verify-installer-static.js                # 静态检查（默认）
//   node scripts/verify-installer-static.js --selftest     # 加做临时目录功能自检
//   node scripts/verify-installer-static.js --skip-msi --skip-nsis
//
// 退出码：0 全部通过；1 有失败项。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const option = (name) => args.includes(name);
const SELFTEST = option('--selftest') || option('--functional');
const SKIP_MSI = option('--skip-msi');
const SKIP_NSIS = option('--skip-nsis');

const results = [];
function record(status, name, detail) {
  results.push({ status, name, detail });
  const suffix = detail ? ' — ' + detail : '';
  console.log('[' + status + '] ' + name + suffix);
}
const pass = (name, detail) => record('PASS', name, detail);
const fail = (name, detail) => record('FAIL', name, detail);
const skip = (name, detail) => record('SKIP', name, detail);

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function walkFiles(dir, maxDepth, visitor, depth = 0) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth < maxDepth) walkFiles(full, maxDepth, visitor, depth + 1);
    } else if (entry.isFile()) {
      visitor(full);
    }
  }
}

function findTool(prefixPattern, exeName) {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return null;
  const cache = path.join(localAppData, 'electron-builder', 'Cache');
  if (!fs.existsSync(cache)) return null;
  let found = null;
  for (const entry of fs.readdirSync(cache)) {
    if (found) break;
    if (!prefixPattern.test(entry)) continue;
    walkFiles(path.join(cache, entry), 5, (file) => {
      if (!found && path.basename(file).toLowerCase() === exeName) found = file;
    });
  }
  return found;
}

function runPowerShell(scriptPath, scriptArgs = [], options = {}) {
  const allArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...scriptArgs];
  const result = { status: 0, stdout: '', stderr: '' };
  try {
    result.stdout = execFileSync('powershell.exe', allArgs, {
      encoding: 'utf8',
      cwd: options.cwd || ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: options.timeout || 180000,
    });
  } catch (error) {
    result.status = typeof error.status === 'number' ? error.status : -1;
    result.stdout = String(error.stdout || '');
    result.stderr = String(error.stderr || '');
  }
  return result;
}

function parseJsonOutput(text) {
  const start = text.indexOf('{');
  if (start < 0) throw new Error('no JSON in output: ' + text.slice(0, 400));
  return JSON.parse(text.slice(start));
}

function writeAsciiScript(dir, name, body) {
  const file = path.join(dir, name);
  // 这些 helper 一律 ASCII，避免 PowerShell 5.1 的 UTF-8/GBK 坑。
  fs.writeFileSync(file, body.replace(/\r?\n/g, '\r\n'), 'ascii');
  return file;
}

// ---------------------------------------------------------------------------
// 1. 脚本编码 + 解析
// ---------------------------------------------------------------------------

function checkScriptEncoding() {
  const files = ['build/service-install.ps1', 'build/service-uninstall.ps1', 'build/installer.nsh'];
  const tmp = tempDir('fu-verify-parse-');
  const helper = writeAsciiScript(tmp, 'parse.ps1', `
param([string]$Path)
$errors = $null
$tokens = $null
[void][System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path -LiteralPath $Path).Path, [ref]$tokens, [ref]$errors)
$items = @()
foreach ($e in @($errors)) { $items += @{ message = [string]$e.Message; line = [int]$e.Extent.StartLineNumber } }
ConvertTo-Json -Compress -Depth 4 @{ errors = $items }
`);
  for (const relative of files) {
    const full = path.join(ROOT, relative);
    const bytes = fs.readFileSync(full);
    const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    if (hasBom) {
      pass(relative + ' UTF-8 BOM', 'PowerShell 5.1/NSIS 能正确读取中文');
    } else {
      fail(relative + ' UTF-8 BOM', '缺少 BOM：PowerShell 5.1 在中文系统上会按 GBK 解析并报语法错误');
    }
    if (!relative.endsWith('.ps1')) continue;
    const output = runPowerShell(helper, ['-Path', full]);
    try {
      const parsed = parseJsonOutput(output.stdout);
      const errorCount = Array.isArray(parsed.errors) ? parsed.errors.length : 0;
      if (errorCount === 0) {
        pass(relative + ' PowerShell 解析', '0 个语法错误');
      } else {
        fail(relative + ' PowerShell 解析', errorCount + ' 个错误，首个：' + JSON.stringify(parsed.errors[0]));
      }
    } catch (error) {
      fail(relative + ' PowerShell 解析', '解析器输出无法读取：' + error.message);
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 2. MSI 自定义动作
// ---------------------------------------------------------------------------

function extractInlineScript(commandLine) {
  const marker = '-Command "';
  const start = commandLine.indexOf(marker);
  if (start < 0) return '';
  const from = start + marker.length;
  const to = commandLine.lastIndexOf('"');
  return to > from ? commandLine.slice(from, to) : '';
}

function checkMsiPatch() {
  let patch;
  try {
    patch = require('./patch-msi-template.js');
  } catch (error) {
    fail('MSI 补丁脚本可加载', error.message);
    return;
  }
  if (!fs.existsSync(patch.TEMPLATE_PATH)) {
    skip('MSI 模板存在', '未找到 ' + patch.TEMPLATE_PATH + '（先 npm install）');
    return;
  }

  const onDisk = fs.readFileSync(patch.TEMPLATE_PATH, 'utf8');
  let patched;
  try {
    patched = patch.patchTemplate(onDisk);
  } catch (error) {
    fail('MSI 模板补丁可应用', error.message);
    return;
  }
  pass('MSI 模板补丁可应用', 'rev=' + patch.PATCH_REV);

  if (patched === onDisk) {
    pass('MSI 模板已是当前 rev', 'rev=' + patch.PATCH_REV);
  } else {
    fail('MSI 模板已是当前 rev', '磁盘模板不是 rev=' + patch.PATCH_REV + '，请先运行 npm run patch:msi 再打包');
  }

  const block = patch.extractServiceBlock(patched);
  if (!block) {
    fail('MSI 服务动作片段存在', '未找到 FileUpdateServiceCustomAction 片段');
    return;
  }
  const preprocessed = patch.simulateTemplatePreprocess(block);
  if (preprocessed === block) {
    pass('MSI 动作文本不受 EJS 预处理影响', '无 "{{"/"}}"/"${" 序列');
  } else {
    fail('MSI 动作文本不受 EJS 预处理影响', '预处理后内容变化（1.0.23 P1-1 的同类问题）');
  }

  const actionRegex = /<CustomAction Id="([A-Za-z]+)"[\s\S]*?\/>/g;
  const actions = new Map();
  let match;
  while ((match = actionRegex.exec(block)) !== null) {
    actions.set(match[1], match[0]);
  }

  const expectations = [
    ['StopFileUpdateServiceBeforeUpgrade', 'check'],
    ['StopFileUpdateServiceBeforeInstallFiles', 'check'],
    ['VerifyFileUpdateStoppedBeforeUpgrade', 'check'],
    ['VerifyFileUpdateStoppedBeforeInstallFiles', 'check'],
    ['KillFileUpdateShellBeforeUpgrade', 'ignore'],
    ['KillFileUpdateShellBeforeInstallFiles', 'ignore'],
    ['InstallFileUpdateService', 'check'],
  ];
  for (const [id, returnMode] of expectations) {
    const action = actions.get(id);
    if (!action) {
      fail('MSI 动作 ' + id, '缺失');
      continue;
    }
    const returnMatch = /Return="([a-zA-Z]+)"/.exec(action);
    const actual = returnMatch ? returnMatch[1] : '';
    if (actual === returnMode) {
      pass('MSI 动作 ' + id, 'Return="' + actual + '"');
    } else {
      fail('MSI 动作 ' + id, '期望 Return="' + returnMode + '"，实际 "' + actual + '"');
    }
    const target = /ExeCommand="([\s\S]*?)"/.exec(action);
    if (target) {
      // XML 反转义后再量长度（&quot; -> "）
      const raw = target[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
      if (raw.length > patch.MSI_TARGET_MAX_LENGTH) {
        fail('MSI 动作 ' + id + ' Target 长度', raw.length + ' 字符，上限 ' + patch.MSI_TARGET_MAX_LENGTH);
      } else {
        pass('MSI 动作 ' + id + ' Target 长度', raw.length + '/' + patch.MSI_TARGET_MAX_LENGTH);
      }
    }
    const inline = extractInlineScript(action);
    if (inline) {
      if (inline.includes('}}') || inline.includes('{{') || inline.includes('${')) {
        fail('MSI 动作 ' + id + ' 内联脚本', '含模板危险序列');
      }
    }
  }

  const sequence = block.match(/<Custom Action="[A-Za-z]+"[^>]*>[^<]*<\/Custom>/g) || [];
  const sequenceText = sequence.join('\n');
  const checks = [
    ['stop 在 RemoveExistingProducts 之前', 'Action="StopFileUpdateServiceBeforeUpgrade" Before="RemoveExistingProducts"'],
    ['stop 在 InstallFiles 之前', 'Action="StopFileUpdateServiceBeforeInstallFiles" Before="InstallFiles"'],
    ['kill 在 stop 之后', 'Action="KillFileUpdateShellBeforeInstallFiles" After="StopFileUpdateServiceBeforeInstallFiles"'],
    ['verify 在 kill 之后', 'Action="VerifyFileUpdateStoppedBeforeInstallFiles" After="KillFileUpdateShellBeforeInstallFiles"'],
    ['服务安装在 InstallFiles 之后', '<Custom Action="InstallFileUpdateService" After="InstallFiles">NOT REMOVE</Custom>'],
    ['卸载只在真正卸载时执行', '<Custom Action="UninstallFileUpdateService" Before="RemoveFiles">REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE</Custom>'],
  ];
  for (const [label, needle] of checks) {
    if (sequenceText.includes(needle)) pass('MSI 序列：' + label);
    else fail('MSI 序列：' + label, '缺少 ' + needle);
  }

  // 内联 PowerShell 语法（用解析器验证，防止再次出现“缺两个右花括号”）
  const tmp = tempDir('fu-verify-ca-');
  const helper = writeAsciiScript(tmp, 'parse.ps1', `
param([string]$Path)
$errors = $null
$tokens = $null
[void][System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path -LiteralPath $Path).Path, [ref]$tokens, [ref]$errors)
$items = @()
foreach ($e in @($errors)) { $items += @{ message = [string]$e.Message; line = [int]$e.Extent.StartLineNumber } }
ConvertTo-Json -Compress -Depth 4 @{ errors = $items }
`);
  for (const id of ['StopFileUpdateServiceBeforeUpgrade', 'VerifyFileUpdateStoppedBeforeUpgrade']) {
    const action = actions.get(id);
    if (!action) continue;
    const inline = extractInlineScript(action);
    if (!inline) continue;
    const file = path.join(tmp, id + '.ps1');
    fs.writeFileSync(file, inline.replace(/\r?\n/g, '\r\n'), 'ascii');
    const output = runPowerShell(helper, ['-Path', file]);
    try {
      const parsed = parseJsonOutput(output.stdout);
      const count = Array.isArray(parsed.errors) ? parsed.errors.length : 0;
      if (count === 0) pass('MSI 动作 ' + id + ' 内联脚本语法', '0 个解析错误');
      else fail('MSI 动作 ' + id + ' 内联脚本语法', count + ' 个错误，首个：' + JSON.stringify(parsed.errors[0]));
    } catch (error) {
      fail('MSI 动作 ' + id + ' 内联脚本语法', error.message);
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });

  verifyMsiWithWix(block);
}

function verifyMsiWithWix(block) {
  if (SKIP_MSI) {
    skip('MSI 探针编译', '--skip-msi');
    return;
  }
  if (process.platform !== 'win32') {
    skip('MSI 探针编译', '仅 Windows 可用');
    return;
  }
  const candle = findTool(/^wix-/i, 'candle.exe');
  const light = findTool(/^wix-/i, 'light.exe');
  if (!candle || !light) {
    skip('MSI 探针编译', '未找到 electron-builder 缓存的 WiX（不影响 --skip-msi 之外的静态检查）');
    return;
  }
  const tmp = tempDir('fu-verify-msi-');
  const wxsPath = path.join(tmp, 'probe.wxs');
  const head = `<?xml version="1.0" encoding="UTF-8"?>
<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">
  <Product Id="*" Name="FileUpdateProbe" UpgradeCode="{9D4F2E6A-3B7C-4D1E-9A52-6C8F0B1D2E34}" Version="1.0.23.0" Language="1033" Codepage="65001" Manufacturer="FileUpdate">
    <Package Compressed="yes" InstallerVersion="500"/>
    <MediaTemplate EmbedCab="yes"/>
    <Directory Id="TARGETDIR" Name="SourceDir">
      <Directory Id="ProgramFiles64Folder">
        <Directory Id="APPLICATIONFOLDER" Name="FileUpdate"/>
      </Directory>
    </Directory>
    <Feature Id="ProductFeature" Absent="disallow"><ComponentGroupRef Id="ProductComponents"/></Feature>
`;
  const tail = `    <ComponentGroup Id="ProductComponents" Directory="APPLICATIONFOLDER">
      <Component Id="TestComp" Guid="{4F7C3B2A-1D6E-4A9B-8C21-7E5D3A9F1B64}" Win64="yes">
        <RegistryKey Root="HKLM" Key="Software\\FileUpdateProbe"><RegistryValue Type="string" Value="1" KeyPath="yes"/></RegistryKey>
      </Component>
    </ComponentGroup>
  </Product>
</Wix>
`;
  fs.writeFileSync(wxsPath, head + block + tail, 'utf8');

  let buildOutput = '';
  try {
    buildOutput += execFileSync(candle, ['-arch', 'x64', wxsPath], { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    buildOutput += execFileSync(light, ['-out', 'probe.msi', '-ext', 'WixUIExtension', 'probe.wixobj'], {
      cwd: tmp,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const output = String(error.stdout || '') + String(error.stderr || '');
    fail('MSI 探针编译', 'WiX 编译失败：' + output.slice(0, 600));
    fs.rmSync(tmp, { recursive: true, force: true });
    return;
  }
  if (/ICE03[\s\S]{0,200}String overflow/i.test(buildOutput)) {
    fail('MSI 探针编译', 'ICE03 String overflow（CustomAction Target 超长会被截断）');
  } else {
    pass('MSI 探针编译', 'WiX candle/light 通过，无 ICE03 字符串溢出');
  }

  const msiPath = path.join(tmp, 'probe.msi');
  if (!fs.existsSync(msiPath)) {
    fail('MSI 探针读表', 'probe.msi 未生成');
    fs.rmSync(tmp, { recursive: true, force: true });
    return;
  }
  const helper = writeAsciiScript(tmp, 'read-msi.ps1', `
param([string]$Msi)
$installer = New-Object -ComObject WindowsInstaller.Installer
$db = $installer.OpenDatabase($Msi, 0)
$actions = @()
$view = $db.OpenView("SELECT Action, Type, Target FROM CustomAction")
$view.Execute()
while ($true) {
  $rec = $view.Fetch()
  if (-not $rec) { break }
  $actions += @{ action = [string]$rec.StringData(1); type = [int]$rec.IntegerData(2); target = [string]$rec.StringData(4) }
}
$view.Close()
$seqs = @()
$view2 = $db.OpenView("SELECT Action, Sequence, Condition FROM InstallExecuteSequence")
$view2.Execute()
while ($true) {
  $rec = $view2.Fetch()
  if (-not $rec) { break }
  $seqs += @{ action = [string]$rec.StringData(1); seq = [int]$rec.IntegerData(2); condition = [string]$rec.StringData(3) }
}
$view2.Close()
ConvertTo-Json -Compress -Depth 5 @{ actions = $actions; sequence = $seqs }
`);
  const output = runPowerShell(helper, ['-Msi', msiPath]);
  try {
    const data = parseJsonOutput(output.stdout);
    const byAction = new Map(data.actions.map((item) => [item.action, item]));
    const seq = new Map(data.sequence.map((item) => [item.action, item.seq]));

    const expectType = (id, ignoreReturn) => {
      const item = byAction.get(id);
      if (!item) {
        fail('MSI 探针 Type ' + id, '动作不存在');
        return;
      }
      const isIgnore = (item.type & 0x40) !== 0;
      if (isIgnore === ignoreReturn) {
        pass('MSI 探针 Type ' + id, 'Type=' + item.type + '（' + (isIgnore ? '忽略返回码' : '失败即中止') + '）');
      } else {
        fail('MSI 探针 Type ' + id, 'Type=' + item.type + '，Return 语义不符');
      }
    };
    expectType('StopFileUpdateServiceBeforeUpgrade', false);
    expectType('VerifyFileUpdateStoppedBeforeUpgrade', false);
    expectType('KillFileUpdateShellBeforeUpgrade', true);

    const installFiles = seq.get('InstallFiles');
    const installValidate = seq.get('InstallValidate');
    const orderedBeforeInstallFiles = [
      'StopFileUpdateServiceBeforeUpgrade',
      'KillFileUpdateShellBeforeUpgrade',
      'VerifyFileUpdateStoppedBeforeUpgrade',
      'StopFileUpdateServiceBeforeInstallFiles',
      'KillFileUpdateShellBeforeInstallFiles',
      'VerifyFileUpdateStoppedBeforeInstallFiles',
    ];
    const seqValues = orderedBeforeInstallFiles.map((id) => seq.get(id));
    if (seqValues.some((value) => typeof value !== 'number')) {
      fail('MSI 探针序列', '部分动作没有序列号');
    } else if (seq.get('StopFileUpdateServiceBeforeUpgrade') <= installValidate) {
      fail('MSI 探针序列', 'stop 动作没有排在 InstallValidate 之后');
    } else if (Math.max(...seqValues) >= installFiles) {
      fail('MSI 探针序列', '有 stop/kill/verify 动作排在 InstallFiles 之后');
    } else if (seq.get('InstallFileUpdateService') <= installFiles) {
      fail('MSI 探针序列', '服务安装动作没有排在 InstallFiles 之后');
    } else {
      pass('MSI 探针序列', 'stop/kill/verify 在 InstallFiles(' + installFiles + ') 之前，服务安装在其后');
    }

    const stopAction = byAction.get('StopFileUpdateServiceBeforeUpgrade');
    if (stopAction) {
      const tail = stopAction.target.slice(-40);
      if (stopAction.target.includes('catch{;') || tail.endsWith('catch{')) {
        fail('MSI 探针 Target 完整性', 'Target 疑似被截断：' + tail);
      } else {
        pass('MSI 探针 Target 完整性', '长度 ' + stopAction.target.length + '，结尾 ' + JSON.stringify(tail));
      }
    }
  } catch (error) {
    fail('MSI 探针读表', '无法解析读表输出：' + error.message + ' ' + output.stdout.slice(0, 300));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 3. NSIS 语法
// ---------------------------------------------------------------------------

function checkNsis() {
  if (SKIP_NSIS) {
    skip('NSIS 探针编译', '--skip-nsis');
    return;
  }
  if (process.platform !== 'win32') {
    skip('NSIS 探针编译', '仅 Windows 可用');
    return;
  }
  const makensis = findTool(/^nsis-/i, 'makensis.exe');
  if (!makensis) {
    skip('NSIS 探针编译', '未找到 electron-builder 缓存的 NSIS');
    return;
  }
  const tmp = tempDir('fu-verify-nsis-');
  const includePath = path.join(ROOT, 'build', 'installer.nsh');
  // makensis (ANSI build) cannot open an include under a non-ASCII project path
  // such as "I:\安装包\...\build\installer.nsh"; stage it in the ASCII temp dir.
  const stagedInclude = path.join(tmp, 'installer.nsh');
  fs.copyFileSync(includePath, stagedInclude);
  const harness = `Unicode true
!include LogicLib.nsh
!include WinMessages.nsh
!include FileFunc.nsh
!define BUILD_UNINSTALLER
!define INSTALL_MODE_PER_ALL_USERS
!define INSTALL_MODE_PER_ALL_USERS_REQUIRED
!define INSTALL_REGISTRY_KEY "Software\\FileUpdateVerify"
!define UNINSTALL_FILENAME "Uninstall FileUpdate.exe"
!define VERSION "1.0.23"
!define PRODUCT_NAME "FileUpdate"
!define isUpdated \`"" isUpdated ""\`
!macro _isUpdated _a _b _t _f
  StrCmp "0" "1" \`\${_t}\` \`\${_f}\`
!macroend
!define UAC_IsAdmin \`"" UAC_IsAdmin ""\`
!macro _UAC_IsAdmin _a _b _t _f
  StrCmp "0" "1" \`\${_t}\` \`\${_f}\`
!macroend
!macro UAC_RunElevated
  StrCpy $0 0
  StrCpy $1 2
  StrCpy $2 0
!macroend
!include "${stagedInclude.replace(/\\/g, '\\\\')}"
Name "FileUpdateVerify"
OutFile "verify.exe"
InstallDir "$TEMP\\FileUpdateVerify"
Section "install"
  !insertmacro customInit
  !insertmacro customCheckAppRunning
  !insertmacro customInstall
SectionEnd
Section "uninstall"
  !insertmacro customUnInit
  !insertmacro customCheckAppRunning
  !insertmacro customUnInstall
  !insertmacro customRemoveFiles
SectionEnd
`;
  const nsiPath = path.join(tmp, 'verify.nsi');
  fs.writeFileSync(nsiPath, harness, 'utf8');
  try {
    const output = execFileSync(makensis, ['/V2', '/NOCD', nsiPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    pass('NSIS 探针编译', 'makensis 通过（' + path.basename(makensis) + '）');
    if (/unknown variable|未知变量/i.test(output)) {
      fail('NSIS 探针编译告警', '存在未知变量：' + output.split(/\r?\n/).slice(0, 4).join(' | '));
    }
  } catch (error) {
    const output = String(error.stdout || '') + String(error.stderr || '');
    fail('NSIS 探针编译', 'makensis 失败：' + output.slice(0, 800));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 4. 策略断言
// ---------------------------------------------------------------------------

function checkPolicies() {
  const read = (relative) => fs.readFileSync(path.join(ROOT, relative), 'utf8');
  const policies = [
    [
      'build/installer.nsh',
      [
        ['静默卸载用 UAC 插件提升', 'UAC_RunElevated'],
        ['替换 electron-builder 的应用运行检查', 'customCheckAppRunning'],
        ['把子进程退出码返回给调用方', 'SetErrorLevel $2'],
        ['停止服务并校验', 'FileUpdateStopServiceAndProcesses'],
        ['升级时要求服务确实停止', '-Upgrade -RequireStopped'],
        ['停止失败返回 3', 'SetErrorLevel 3'],
        ['安装自检失败返回 4', 'SetErrorLevel 4'],
        ['per-machine 右键菜单写 HKLM', 'FileUpdateWriteContextMenu HKLM'],
        ['覆盖安装备份 data', 'robocopy'],
        ['保留数据目录', 'deleteAppDataOnUninstall=false'],
      ],
      [['不再用 runas 重新执行卸载器', 'runas']],
    ],
    [
      'build/service-install.ps1',
      [
        ['ACL 保留已有 ACE（保护继承）', 'SetAccessRuleProtection'],
        ['目录用 DirectorySecurity', 'DirectorySecurity'],
        ['空 DACL 用 takeown 修复', 'takeown.exe'],
        ['读取 app.asar 版本', 'Get-AppAsarPackageVersion'],
        ['版本一致性自检', 'Test-InstallVersionConsistency'],
        ['配置快照/比对', 'Get-ConfigSignature'],
        ['版本不一致退出码 6', 'exit 6'],
        ['接收安装器期望版本', 'ExpectedVersion'],
      ],
      [
        ['不再用 icacls /inheritance:r 清空继承 ACE', "'/inheritance:r'"],
        ['不再用 icacls /remove:g 递归删 ACE', "'/remove:g'"],
      ],
    ],
    [
      'build/service-uninstall.ps1',
      [
        ['升级模式可要求停止', 'RequireStopped'],
        ['停止不干净返回 3', 'exit 3'],
        ['清理 HKLM/HKCU/HKU 右键菜单', 'Remove-FileUpdateContextMenu'],
        ['清理公共快捷方式', 'Remove-FileUpdateShortcuts'],
        ['校验 Web 端口残留', 'Test-FileUpdatePortReleased'],
        ['升级模式只停服务', '-Upgrade'],
      ],
      [],
    ],
    [
      'scripts/patch-msi-template.js',
      [
        ['停止失败会让 MSI 中止', 'Return="check"'],
        ['Target 长度上限校验', 'MSI_TARGET_MAX_LENGTH'],
        ['模拟 EJS 预处理校验', 'simulateTemplatePreprocess'],
        ['模板危险序列断言', 'assertTemplateSafe'],
        ['停止逻辑拆成短动作', 'buildVerifyStoppedCommand'],
      ],
      [],
    ],
    [
      'electron-builder.yml',
      [
        ['NSIS 使用自定义脚本', 'include: build/installer.nsh'],
        ['卸载保留用户数据', 'deleteAppDataOnUninstall: false'],
        ['固定 MSI 升级码', 'upgradeCode:'],
        ['携带安装脚本', 'to: engine/service/install-service.ps1'],
        ['携带卸载脚本', 'to: engine/service/uninstall-service.ps1'],
      ],
      [],
    ],
  ];

  for (const [relative, required, forbidden] of policies) {
    let text;
    try {
      text = read(relative);
    } catch (error) {
      fail('策略断言 ' + relative, '读取失败：' + error.message);
      continue;
    }
    for (const [label, needle] of required) {
      if (text.includes(needle)) pass(relative + '：' + label);
      else fail(relative + '：' + label, '缺少 ' + JSON.stringify(needle));
    }
    for (const [label, needle] of forbidden) {
      if (!text.includes(needle)) pass(relative + '：' + label);
      else fail(relative + '：' + label, '仍然包含 ' + JSON.stringify(needle));
    }
  }
}

// ---------------------------------------------------------------------------
// 5. 功能自检（临时目录，不装服务、不写 HKLM）
// ---------------------------------------------------------------------------

function checkSelfTest() {
  if (SELFTEST === false) {
    skip('功能自检', '未指定 --selftest');
    return;
  }
  const asarSource = path.join(ROOT, 'dist', 'win-unpacked', 'resources', 'app.asar');
  if (!fs.existsSync(asarSource)) {
    skip('功能自检', '未找到 dist/win-unpacked/resources/app.asar（先打包）');
    return;
  }
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const root = tempDir('fu-selftest-');
  const dataDir = path.join(root, 'data');
  const programData = path.join(root, 'ProgramData');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'resources'), { recursive: true });
  fs.copyFileSync(asarSource, path.join(root, 'resources', 'app.asar'));
  // 主程序占位：版本资源为空时脚本会跳过 exe 版本比对，只比对 app.asar 与期望版本。
  fs.writeFileSync(path.join(root, 'FileUpdate.exe'), 'stub', 'ascii');
  const config = {
    webToken: 'selftest-token-0123456789abcdef',
    sourceDir: 'C:\\Users\\Public\\Documents\\FileUpdate\\Source',
    outputDir: 'C:\\Users\\Public\\Documents\\FileUpdate\\Output',
    webPort: 980,
    webBind: '127.0.0.1',
    webEnabled: true,
  };
  const configPath = path.join(dataDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'history.json'), '{"jobs":[]}', 'utf8');
  const markerPath = path.join(dataDir, 'user-marker-1.0.22.txt');
  fs.writeFileSync(markerPath, 'marker', 'utf8');

  const fixture = writeAsciiScript(root, 'prepare.ps1', `
param([string]$Root, [string]$Marker, [string]$Data)
& icacls.exe $Root /grant "*S-1-5-32-545:(OI)(CI)M" | Out-Null
& icacls.exe $Data /grant "*S-1-5-32-545:(OI)(CI)M" | Out-Null
& icacls.exe $Marker /inheritance:e | Out-Null
$empty = New-Object System.Security.AccessControl.FileSecurity
$empty.SetAccessRuleProtection($true, $false)
Set-Acl -LiteralPath $Marker -AclObject $empty
$sas = Get-Acl -LiteralPath $Marker
$count = @($sas.Access).Count
Write-Output ("MARKER_ACES_BEFORE=" + $count)
`);
  const before = runPowerShell(fixture, ['-Root', root, '-Marker', markerPath, '-Data', dataDir]);
  const beforeCount = (/MARKER_ACES_BEFORE=(\d+)/.exec(before.stdout) || [])[1];

  const installScript = path.join(ROOT, 'build', 'service-install.ps1');
  const uninstallScript = path.join(ROOT, 'build', 'service-uninstall.ps1');
  const configBytesBefore = fs.readFileSync(configPath);

  const good = runPowerShell(installScript, [
    '-InstallRoot', root,
    '-ProgramDataRoot', programData,
    '-SkipService',
    '-SkipRegistration',
    '-ImportCertificate', '0',
    '-DataAcl', 'interactive-user',
    '-DataAclUser', os.userInfo().username,
    '-ExpectedVersion', version,
  ]);
  if (good.status === 0) pass('自检：install-service.ps1 退出码', '0');
  else fail('自检：install-service.ps1 退出码', String(good.status) + ' ' + (good.stdout + good.stderr).slice(-600));

  const configBytesAfter = fs.readFileSync(configPath);
  if (Buffer.compare(configBytesBefore, configBytesAfter) === 0) {
    pass('自检：config.json 升级前后字节一致', 'token/sourceDir/outputDir 未被重置');
  } else {
    fail('自检：config.json 升级前后字节一致', '配置被改写：' + configBytesAfter.toString('utf8').slice(0, 300));
  }

  const inspect = writeAsciiScript(root, 'inspect.ps1', `
param([string]$Marker, [string]$Data)
$acl = Get-Acl -LiteralPath $Marker
$aces = @()
foreach ($rule in @($acl.Access)) {
  $aces += @{ sid = ($rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value); rights = [string]$rule.FileSystemRights }
}
$readable = $true
try { $null = Get-Content -LiteralPath $Marker -Raw -ErrorAction Stop } catch { $readable = $false }
$emptyDacls = @()
foreach ($item in @(Get-ChildItem -LiteralPath $Data -Force -Recurse -ErrorAction SilentlyContinue)) {
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
  $childAcl = Get-Acl -LiteralPath $item.FullName -ErrorAction SilentlyContinue
  if (-not $childAcl -or @($childAcl.Access).Count -eq 0) { $emptyDacls += $item.FullName }
}
$broadWrite = $false
$mask = [System.Security.AccessControl.FileSystemRights]'WriteData, AppendData, Delete, DeleteSubdirectoriesAndFiles, WriteAttributes, WriteExtendedAttributes, ChangePermissions, TakeOwnership'
foreach ($rule in @($acl.Access)) {
  if ($rule.AccessControlType -ne 'Allow') { continue }
  $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
  if (($sid -eq 'S-1-5-32-545' -or $sid -eq 'S-1-1-0' -or $sid -eq 'S-1-5-11' -or $sid -eq 'S-1-5-4') -and (($rule.FileSystemRights -band $mask) -ne 0)) { $broadWrite = $true }
}
ConvertTo-Json -Compress -Depth 5 @{ aces = $aces; readable = $readable; emptyDacls = $emptyDacls; broadWrite = $broadWrite }
`);
  const inspected = runPowerShell(inspect, ['-Marker', markerPath, '-Data', dataDir]);
  try {
    const state = parseJsonOutput(inspected.stdout);
    const sids = (state.aces || []).map((ace) => ace.sid);
    if (sids.includes('S-1-5-18') && sids.includes('S-1-5-32-544')) {
      pass('自检：空 DACL 已修复', 'SYSTEM/Administrators 已授权（修复前 ' + beforeCount + ' 个 ACE）');
    } else {
      fail('自检：空 DACL 已修复', '修复后 ACE：' + JSON.stringify(state.aces));
    }
    if (state.readable) pass('自检：旧数据文件可读', 'Get-Content 成功');
    else fail('自检：旧数据文件可读', '仍然 Access denied');
    if ((state.emptyDacls || []).length === 0) pass('自检：数据目录无空 DACL 文件');
    else fail('自检：数据目录无空 DACL 文件', JSON.stringify(state.emptyDacls));
    if (!state.broadWrite) pass('自检：旧数据文件无普通用户写权限');
    else fail('自检：旧数据文件无普通用户写权限', '仍存在 Everyone/Users/Authenticated Users 写 ACE');
  } catch (error) {
    fail('自检：ACL 复核', error.message + ' ' + inspected.stdout.slice(0, 300));
  }

  const mismatch = runPowerShell(installScript, [
    '-InstallRoot', root,
    '-ProgramDataRoot', programData,
    '-SkipService',
    '-SkipRegistration',
    '-ImportCertificate', '0',
    '-DataAcl', 'interactive-user',
    '-DataAclUser', os.userInfo().username,
    '-ExpectedVersion', '9.9.9',
  ]);
  if (mismatch.status === 6) {
    pass('自检：版本不一致返回 6', 'app.asar=' + version + '，期望 9.9.9');
  } else {
    fail('自检：版本不一致返回 6', '实际退出码 ' + mismatch.status);
  }

  const upgrade = runPowerShell(uninstallScript, [
    '-Upgrade',
    '-RequireStopped',
    '-InstallRoot', root,
    '-ProgramDataRoot', programData,
  ]);
  if (upgrade.status === 0) pass('自检：uninstall-service.ps1 -Upgrade -RequireStopped', '0（无服务时快速成功）');
  else fail('自检：uninstall-service.ps1 -Upgrade -RequireStopped', '退出码 ' + upgrade.status);

  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    console.log('  （临时目录清理失败，可手动删除：' + root + '）');
  }
}

// ---------------------------------------------------------------------------

function main() {
  console.log('FileUpdate 安装器静态验证');
  console.log('工程目录：' + ROOT);
  console.log('');
  checkScriptEncoding();
  console.log('');
  checkMsiPatch();
  console.log('');
  checkNsis();
  console.log('');
  checkPolicies();
  console.log('');
  checkSelfTest();
  console.log('');

  const failed = results.filter((item) => item.status === 'FAIL');
  const passed = results.filter((item) => item.status === 'PASS').length;
  const skipped = results.filter((item) => item.status === 'SKIP').length;
  console.log('结果：' + passed + ' 通过，' + failed.length + ' 失败，' + skipped + ' 跳过');
  if (failed.length > 0) {
    for (const item of failed) console.log('  FAIL ' + item.name + (item.detail ? ' — ' + item.detail : ''));
    process.exitCode = 1;
  }
}

main();
