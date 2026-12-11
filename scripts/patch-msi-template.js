'use strict';

// electron-builder 的 MSI target 不读取 NSIS 的 installer.nsh。
// 本脚本在生成的 WiX 工程模板中追加/更新：
//   1) HKLM 右键菜单（安装完成即有）
//   2) FileUpdateService 的停止/安装/卸载自定义动作
//
// 1.0.23 修复（rev=4）：
//   - 覆盖升级前“停止服务”的自定义动作原来是一段内联 PowerShell，里面 `catch{}}`
//     含 "}}"；electron-builder 在渲染 template.xml 之前会做
//       .replace(/{{/g,'<%').replace(/}}/g,'%>').replace(/\${([^}]+)}/g,'<%=$1%>')
//     （见 app-builder-lib/out/targets/MsiTarget.js），于是 Target 里的 "}}" 被换成
//     "%>"，PowerShell 报 2 个“缺少右 }”；而 Type 98（Return="ignore"）把失败静默
//     忽略 —— 覆盖升级时服务没停，javaw/FileUpdate 继续占用 resources\app.asar，
//     MSI 只能返回 3010 交给重启替换，升级后仍是 1.0.22 前端。
//   - 现在插入模板的文本里不出现 `{{` `}}` `${` `<%` `%>`（assertTemplateSafe
//     构建期强制），并对插入片段做“模拟预处理不改变内容”的断言。
//   - CustomAction.Target 是 MSI 的 Formatted 字段，上限 255 字符（ICE03 String
//     overflow），所以停止逻辑拆成三条短动作：stop（check）/ kill（ignore，因为
//     taskkill 未命中返回 128）/ verify（check，3=服务仍在运行、4=仍有进程）。
//   - 这组动作在 InstallValidate 之后（RemoveExistingProducts 之前）执行一次，
//     并在 InstallFiles 之前再执行一次，作为“服务被重新拉起”时的第二次机会。
//   - 服务安装（deferred）仍在 InstallFiles 之后，条件 NOT REMOVE：首次安装、
//     覆盖升级、修复都会重新注册服务，并由 install-service.ps1 做
//     “exe 版本 / app.asar 版本 / 安装器期望版本”一致性自检。
//   - 卸载动作只在真正卸载时执行（REMOVE="ALL"）。原来的
//     "Installed AND NOT UPGRADINGPRODUCTCODE" 在覆盖升级时也成立，导致新包在
//     RemoveFiles 前把服务/证书/元数据整体卸载（还会卡在
//     Get-NetTCPConnection），必须改成 REMOVE="ALL"。
//   - rev 升级是幂等的：已存在旧版本补丁时会整体替换。
//
// 1.0.24 修复（rev=5）：
//   - 真正根因不是“相对路径”，而是 build\service-install.ps1 被保存成了
//     “无 BOM 的 UTF-8”。Windows PowerShell 5.1 读取无 BOM 脚本时按 ANSI
//     （中文系统为 GB2312）解码，中文字符串里的引号被当成双字节字符的一部分，
//     解析出 29 个语法错误后直接 exit 1；MSI 延迟动作因此得到 1722 -> 1603，
//     脚本一行都没执行（C:\ProgramData\FileUpdate\logs\install-service.log
//     根本不存在就是证据）。build/service-install.ps1 已加回 UTF-8 BOM，
//     scripts/after-pack-sign.js 在打包后强制校验，避免再次回归。
//   - Install/UninstallFileUpdateService 仍然改成绝对脚本路径：
//       CustomActionData = [APPLICATIONFOLDER]resources\engine\service\*.ps1
//       ExeCommand       = ... -File "[CustomActionData]"
//     延迟动作拿到的就是格式化后的绝对路径，不再依赖工作目录。
//   - 默认安装目录改为 D:\Program Files\FileUpdate\：用 Property 表覆盖
//     APPLICATIONFOLDER 目录属性的默认值（支持安装界面/命令行
//     APPLICATIONFOLDER=... 覆盖，MSI 会把目录属性格式化成带尾反斜杠的路径）。
//   - 两个 Stop CA 用 try/catch 包住 Stop/WaitForStatus，catch 写成 "catch{ }"
//     （花括号之间留空格），既不会出现被模板预处理吞掉的 "}}" 序列，也避免
//     .NET 方法异常（$ErrorActionPreference 无法吞掉）让 CA 以 1722 失败。
//
// 1.0.24 修复（rev=9，覆盖升级 3010/重启后丢失 app.asar + 卸载卡死 + 僵尸进程误判 + 卸载仅限真正卸载）：
//   - 覆盖升级时，旧产品的卸载（RemoveExistingProducts）会先删文件；如果此时
//     服务/Web 宿主还开着 app.asar、icudtl.dat 等，MSI 会把“删除这些路径”排进
//     PendingFileRenameOperations，重启后连新装的文件一起删掉（实测 3010）。
//   - 因此 stop/kill/verify 三个动作改成 Before="RemoveExistingProducts"，
//     在旧产品卸载之前就停服务、结束进程，让旧文件可删、不再产生待重启删除项。
//   - Before InstallFiles 的第二组 stop/kill/verify 保留，防止卸载后又被拉起。
//   - VerifyFileUpdateStopped 增加 "?{-not $_.HasExited}"：Windows 上已退出但
//     句柄未释放的僵尸进程仍会被 Get-Process 列出（taskkill 报 "no running
//     instance"），原来会把它们当成“仍在运行”而误判升级失败。
//   - UninstallFileUpdateService 条件改为 REMOVE="ALL"（仅真正卸载时执行）。
const fs = require('node:fs');
const path = require('node:path');

const PATCH_REV = 9;
const MSI_TARGET_MAX_LENGTH = 255;
// 甲方要求：默认安装到 D:\Program Files\FileUpdate\（仍允许在安装界面或命令行
// 用 APPLICATIONFOLDER=... 覆盖）。值必须以反斜杠结尾：插入模板的
// [APPLICATIONFOLDER]resources\... 依赖目录属性的尾反斜杠。
const DEFAULT_INSTALL_DIR = 'D:\\Program Files\\FileUpdate\\';
const DEFAULT_INSTALL_DIR_MARKER = 'FileUpdateDefaultInstallDir';
const INSTALL_SCRIPT_RELATIVE = 'resources\\engine\\service\\install-service.ps1';
const UNINSTALL_SCRIPT_RELATIVE = 'resources\\engine\\service\\uninstall-service.ps1';
const TEMPLATE_PATH = path.join(
  __dirname,
  '..',
  'node_modules',
  'app-builder-lib',
  'templates',
  'msi',
  'template.xml'
);
const COMPONENT_GROUP_START = '    <ComponentGroup Id="ProductComponents" Directory="APPLICATIONFOLDER">';
const COMPONENT_GROUP_END = '    </ComponentGroup>';

// 这些序列会被 electron-builder 的模板预处理吃掉，绝不能出现在插入模板的文本里。
const TEMPLATE_HAZARDS = [
  ['{{', '会被 ejs 预处理替换成 <%'],
  ['}}', '会被 ejs 预处理替换成 %>（1.0.23 缺两个右花括号的根因）'],
  ['${', '会被 ejs 预处理当成 <%= %> 表达式'],
  ['<%', '是 ejs 标签起始'],
  ['%>', '是 ejs 标签结束'],
];

function xmlEscapeAttribute(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function assertTemplateSafe(text, label) {
  for (const [hazard, why] of TEMPLATE_HAZARDS) {
    const index = text.indexOf(hazard);
    if (index >= 0) {
      throw new Error(
        'MSI 模板危险序列 ' + JSON.stringify(hazard) + '（' + label + '，位置 ' + index + '）：' + why
      );
    }
  }
}

// 与 MsiTarget.js 完全一致的预处理：用于验证渲染后内容不会被改写。
function simulateTemplatePreprocess(text) {
  return text
    .replace(/{{/g, '<%')
    .replace(/}}/g, '%>')
    .replace(/\${([^}]+)}/g, '<%=$1%>');
}

function buildPowerShellCommand(script) {
  assertTemplateSafe(script, 'MSI custom action PowerShell');
  return 'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "' + script + '"';
}

// 停止服务并等待真正 STOPPED（45s）；服务不存在/停止失败时不阻断安装，
// 由后面的 Verify CA 统一判定。注意：catch 块必须写成 "catch{ }"（花括号间留
// 空格），否则会出现被 electron-builder 模板预处理吞掉的 "}}" 序列。
// 这里不用 $ErrorActionPreference：.NET 方法（$s.Stop()）抛出的是终止性异常，
// 首选项吞不掉，只有 try/catch 才能真正避免 1722。
function buildStopServiceCommand() {
  const script =
    '$s=Get-Service FileUpdateService -EA 0;' +
    "if($s -and $s.Status -ne 'Stopped'){try{$s.Stop();$s.WaitForStatus('Stopped','00:00:45')}catch{ } };" +
    'exit 0';
  return buildPowerShellCommand(script);
}

// 结束桌面端/Web 子进程。FileUpdate.exe --web-only 也会被 /IM 命中。
function buildKillProcessesCommand() {
  return 'taskkill.exe /F /T /IM FileUpdate.exe /IM FileUpdateCore.exe';
}

// 再次确认服务已停止且没有 FileUpdate 进程。退出码 3=服务仍在运行，4=仍有进程。
// -EA 0 等价于 -ErrorAction SilentlyContinue，用于把命令压在 255 字符限制内。
function buildVerifyStoppedCommand() {
  const script =
    '$s=Get-Service FileUpdateService -EA 0;' +
    "if($s -and $s.Status -ne 'Stopped'){exit 3};" +
    'if(Get-Process FileUpdate,FileUpdateCore -EA 0|?{-not $_.HasExited}){exit 4};' +
    'exit 0';
  return buildPowerShellCommand(script);
}

function buildServiceBlock() {
  const stopCommand = buildStopServiceCommand();
  const killCommand = buildKillProcessesCommand();
  const verifyCommand = buildVerifyStoppedCommand();
  const actions = [
    ['StopFileUpdateServiceBeforeUpgrade', stopCommand, 'check'],
    ['KillFileUpdateShellBeforeUpgrade', killCommand, 'ignore'],
    ['VerifyFileUpdateStoppedBeforeUpgrade', verifyCommand, 'check'],
    ['StopFileUpdateServiceBeforeInstallFiles', stopCommand, 'check'],
    ['KillFileUpdateShellBeforeInstallFiles', killCommand, 'ignore'],
    ['VerifyFileUpdateStoppedBeforeInstallFiles', verifyCommand, 'check'],
  ];
  const customActions = actions
    .map(
      ([id, command, returnMode]) =>
        `    <CustomAction Id="${id}" Directory="TARGETDIR"\n` +
        `      ExeCommand="${xmlEscapeAttribute(command)}"\n` +
        `      Execute="immediate" Return="${returnMode}" />`
    )
    .join('\n');
  // 延迟动作的 ExeCommand（CustomAction 的 Target 列）在“排入执行队列”时就被
  // 格式化，因此 [APPLICATIONFOLDER] 此时会替换成带尾反斜杠的绝对安装目录。
  // 1.0.24 实测：CustomActionSchedule 里直接是
  //   ... -File "D:\Program Files\FileUpdate\resources\engine\service\install-service.ps1"
  // 绝不能用 [CustomActionData]：它在客户端会话里不是属性，会被替换成空串，
  // 于是命令退化成相对路径（1.0.23/1.0.24 的 1722 日志正是如此）。
  const installCommand =
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -File &quot;[APPLICATIONFOLDER]' +
    INSTALL_SCRIPT_RELATIVE + '&quot;';
  const uninstallCommand =
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -File &quot;[APPLICATIONFOLDER]' +
    UNINSTALL_SCRIPT_RELATIVE + '&quot;';
  return `    <!-- FileUpdateServiceCustomAction rev=${PATCH_REV}: stop+kill+verify before RemoveExistingProducts/InstallFiles (Return="check"), (re)register on install/upgrade/repair; scripts are absolute ([APPLICATIONFOLDER] formatted at schedule time) -->
    <CustomAction Id="InstallFileUpdateService"
      Directory="APPLICATIONFOLDER"
      ExeCommand="${installCommand}"
      Execute="deferred" Impersonate="no" Return="check" />
${customActions}
    <CustomAction Id="UninstallFileUpdateService"
      Directory="APPLICATIONFOLDER"
      ExeCommand="${uninstallCommand}"
      Execute="deferred" Impersonate="no" Return="ignore" />
    <InstallExecuteSequence>
      <Custom Action="StopFileUpdateServiceBeforeUpgrade" Before="RemoveExistingProducts">NOT REMOVE</Custom>
      <Custom Action="KillFileUpdateShellBeforeUpgrade" After="StopFileUpdateServiceBeforeUpgrade">NOT REMOVE</Custom>
      <Custom Action="VerifyFileUpdateStoppedBeforeUpgrade" After="KillFileUpdateShellBeforeUpgrade">NOT REMOVE</Custom>
      <Custom Action="StopFileUpdateServiceBeforeInstallFiles" Before="InstallFiles">NOT REMOVE</Custom>
      <Custom Action="KillFileUpdateShellBeforeInstallFiles" After="StopFileUpdateServiceBeforeInstallFiles">NOT REMOVE</Custom>
      <Custom Action="VerifyFileUpdateStoppedBeforeInstallFiles" After="KillFileUpdateShellBeforeInstallFiles">NOT REMOVE</Custom>
      <Custom Action="InstallFileUpdateService" After="InstallFiles">NOT REMOVE</Custom>
      <Custom Action="UninstallFileUpdateService" Before="RemoveFiles">REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE</Custom>
    </InstallExecuteSequence>
`;
}

function buildContextMenuBlock() {
  return `
      <!-- FileUpdate context menu: install-time, machine-wide -->
      <Component Id="FileUpdateContextMenuFile" Guid="{4F7C3B2A-1D6E-4A9B-8C21-7E5D3A9F1B64}" Directory="APPLICATIONFOLDER" Win64="yes">
        <RegistryKey Root="HKLM" Key="Software\\Classes\\*\\shell\\FileUpdate">
          <RegistryValue Type="string" Value="FileUpdate" KeyPath="yes"/>
          <RegistryValue Name="Icon" Type="string" Value="[APPLICATIONFOLDER]FileUpdate.exe,0"/>
          <RegistryKey Key="command">
            <RegistryValue Type="string" Value="&quot;[APPLICATIONFOLDER]FileUpdate.exe&quot; --inplace &quot;%1&quot;"/>
          </RegistryKey>
        </RegistryKey>
      </Component>
      <Component Id="FileUpdateContextMenuDirectory" Guid="{5A8D2C41-6B3F-4E7A-9D10-2C4F8B7A6E35}" Directory="APPLICATIONFOLDER" Win64="yes">
        <RegistryKey Root="HKLM" Key="Software\\Classes\\Directory\\shell\\FileUpdate">
          <RegistryValue Type="string" Value="FileUpdate" KeyPath="yes"/>
          <RegistryValue Name="Icon" Type="string" Value="[APPLICATIONFOLDER]FileUpdate.exe,0"/>
          <RegistryKey Key="command">
            <RegistryValue Type="string" Value="&quot;[APPLICATIONFOLDER]FileUpdate.exe&quot; --inplace &quot;%1&quot;"/>
          </RegistryKey>
        </RegistryKey>
      </Component>
`;
}

// 构建期/静态测试共用的结构校验：缺任何一条都直接失败，避免带着错误序列打包。
function verifyServiceBlock(block) {
  const required = [
    ['stop before upgrade', 'Id="StopFileUpdateServiceBeforeUpgrade"'],
    ['stop before InstallFiles', 'Id="StopFileUpdateServiceBeforeInstallFiles"'],
    ['kill processes before upgrade', 'Id="KillFileUpdateShellBeforeUpgrade"'],
    ['kill processes before InstallFiles', 'Id="KillFileUpdateShellBeforeInstallFiles"'],
    ['verify stopped before upgrade', 'Id="VerifyFileUpdateStoppedBeforeUpgrade"'],
    ['verify stopped before InstallFiles', 'Id="VerifyFileUpdateStoppedBeforeInstallFiles"'],
    ['stop scheduled before RemoveExistingProducts', 'Action="StopFileUpdateServiceBeforeUpgrade" Before="RemoveExistingProducts"'],
    ['stop scheduled before InstallFiles', 'Action="StopFileUpdateServiceBeforeInstallFiles" Before="InstallFiles"'],
    ['verify scheduled after kill before InstallFiles', 'Action="VerifyFileUpdateStoppedBeforeInstallFiles" After="KillFileUpdateShellBeforeInstallFiles"'],
    ['install service on upgrade/repair', '<Custom Action="InstallFileUpdateService" After="InstallFiles">NOT REMOVE</Custom>'],
    ['uninstall only on real uninstall', '<Custom Action="UninstallFileUpdateService" Before="RemoveFiles">REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE</Custom>'],
    ['install runs absolute install-service.ps1', '&quot;[APPLICATIONFOLDER]' + INSTALL_SCRIPT_RELATIVE + '&quot;'],
    ['uninstall runs absolute uninstall-service.ps1', '&quot;[APPLICATIONFOLDER]' + UNINSTALL_SCRIPT_RELATIVE + '&quot;'],
  ];
  for (const [label, needle] of required) {
    if (!block.includes(needle)) {
      throw new Error('MSI template patch verification failed: missing ' + label + ' (' + needle + ')');
    }
  }

  // 1.0.24：延迟动作必须拿绝对路径。[CustomActionData] 在客户端会话里不是
  // 属性，写进 ExeCommand 会被格式化空字符串，最终退化成相对路径。
  if (block.includes('[CustomActionData]')) {
    throw new Error('MSI service block must not use [CustomActionData] in ExeCommand (formatted empty at schedule time)');
  }
  if (block.includes('-File &quot;resources\\')) {
    throw new Error('MSI service block must not run service scripts through a relative path');
  }

  // Type 98（Return="ignore"）会让失败静默通过，1.0.23 的停止服务动作就是这样失效的。
  const customActions = block.match(/<CustomAction Id="[A-Za-z]+"[\s\S]*?\/>/g) || [];
  const byId = new Map();
  for (const action of customActions) {
    const idMatch = /Id="([A-Za-z]+)"/.exec(action);
    if (!idMatch) continue;
    const id = idMatch[1];
    byId.set(id, action);
    const target = /ExeCommand="([\s\S]*?)"/.exec(action);
    if (target && target[1].length > MSI_TARGET_MAX_LENGTH) {
      throw new Error(
        'MSI CustomAction "' + id + '" ExeCommand has ' + target[1].length +
        ' chars; the Target column is limited to ' + MSI_TARGET_MAX_LENGTH
      );
    }
  }
  for (const id of [
    'StopFileUpdateServiceBeforeUpgrade',
    'StopFileUpdateServiceBeforeInstallFiles',
    'VerifyFileUpdateStoppedBeforeUpgrade',
    'VerifyFileUpdateStoppedBeforeInstallFiles',
  ]) {
    const action = byId.get(id);
    if (!action) throw new Error('MSI custom action missing: ' + id);
    if (action.includes('Return="ignore"')) {
      throw new Error('MSI custom action "' + id + '" must not use Return="ignore" (Type 98 ignores failure)');
    }
    if (!action.includes('Return="check"')) {
      throw new Error('MSI custom action "' + id + '" must fail the install on error (Return="check")');
    }
  }
  for (const id of ['KillFileUpdateShellBeforeUpgrade', 'KillFileUpdateShellBeforeInstallFiles']) {
    const action = byId.get(id);
    if (!action) throw new Error('MSI custom action missing: ' + id);
    // taskkill 在“进程不存在”时返回 128，所以这里必须是 ignore。
    if (!action.includes('Return="ignore"')) {
      throw new Error('MSI custom action "' + id + '" must use Return="ignore" (taskkill returns 128 when no process matches)');
    }
  }
  for (const [id, script] of [
    ['InstallFileUpdateService', 'install-service.ps1'],
    ['UninstallFileUpdateService', 'uninstall-service.ps1'],
  ]) {
    const action = byId.get(id);
    if (!action) throw new Error('MSI custom action missing: ' + id);
    if (!action.includes('Execute="deferred"')) {
      throw new Error('MSI custom action "' + id + '" must be deferred (runs as SYSTEM after InstallFiles)');
    }
    if (!action.includes('Impersonate="no"')) {
      throw new Error('MSI custom action "' + id + '" must run elevated (Impersonate="no")');
    }
    if (!action.includes('Directory="APPLICATIONFOLDER"')) {
      throw new Error('MSI custom action "' + id + '" must use APPLICATIONFOLDER as working directory');
    }
    const absolute = '&quot;[APPLICATIONFOLDER]resources\\engine\\service\\' + script + '&quot;';
    if (!action.includes(absolute)) {
      throw new Error('MSI custom action "' + id + '" must invoke the absolute script path ' + absolute);
    }
  }
  if (simulateTemplatePreprocess(block) !== block) {
    throw new Error('MSI service block changes under electron-builder template preprocessing (EJS hazard)');
  }
}

function extractServiceBlock(xml) {
  const start = xml.indexOf('<!-- FileUpdateServiceCustomAction');
  if (start < 0) return '';
  const end = xml.indexOf('</InstallExecuteSequence>', start);
  if (end < 0) return '';
  return xml.slice(start, end + '</InstallExecuteSequence>'.length);
}

// 甲方要求：默认安装到 D:\Program Files\FileUpdate\。用 Property 表里的同名
// 属性覆盖目录属性默认值；MSI 在 CostFinalize 时发现该属性已有值就直接采用，
// 用户在安装界面/命令行传 APPLICATIONFOLDER=... 时仍然优先使用用户值。
function buildDefaultInstallDirBlock() {
  return `    <!-- ${DEFAULT_INSTALL_DIR_MARKER}: 甲方要求默认安装到 D 盘（2026-12-11）；仍支持
         安装界面/命令行 APPLICATIONFOLDER=... 覆盖。值必须以反斜杠结尾，后续
         [APPLICATIONFOLDER]resources\\... 的路径拼接依赖这个尾反斜杠。 -->
    <Property Id="APPLICATIONFOLDER" Value="${DEFAULT_INSTALL_DIR}"/>`;
}

function ensureDefaultInstallDir(xml) {
  const expected = `<Property Id="APPLICATIONFOLDER" Value="${DEFAULT_INSTALL_DIR}"/>`;
  if (xml.includes(expected)) {
    return xml;
  }
  // 自愈：清掉旧的标记块和旧的 APPLICATIONFOLDER 默认值，避免留下两个默认值。
  xml = xml.replace(/[ \t]*<!--\s*FileUpdateDefaultInstallDir[\s\S]*?-->\r?\n?/g, '');
  xml = xml.replace(/[ \t]*<Property Id="APPLICATIONFOLDER"[^>]*\/>\r?\n?/g, '');
  const anchor = '    <Property Id="MSIINSTALLPERUSER" Secure="yes" Value="1"/>';
  if (!xml.includes(anchor)) {
    throw new Error('MSI template anchor for default install directory not found: ' + anchor);
  }
  return xml.replace(anchor, anchor + '\n' + buildDefaultInstallDirBlock());
}

function verifyDefaultInstallDir(xml) {
  const expected = `<Property Id="APPLICATIONFOLDER" Value="${DEFAULT_INSTALL_DIR}"/>`;
  if (!xml.includes(expected)) {
    throw new Error(
      'MSI default install directory is not ' + DEFAULT_INSTALL_DIR + '; expected ' + expected
    );
  }
  const matches = xml.match(/<Property Id="APPLICATIONFOLDER"[^>]*\/>/g) || [];
  if (matches.length !== 1) {
    throw new Error(
      'MSI template must contain exactly one APPLICATIONFOLDER property default, found ' + matches.length
    );
  }
  // 目录默认值里不能出现模板占位符/危险序列。
  if (!/^D:\\Program Files\\FileUpdate\\$/.test(DEFAULT_INSTALL_DIR)) {
    throw new Error('DEFAULT_INSTALL_DIR must stay D:\\Program Files\\FileUpdate\\');
  }
}

function patchTemplate(xml) {
  // 右键菜单组件（保持幂等）
  if (!xml.includes('FileUpdateContextMenuFile')) {
    const endIndex = xml.indexOf(COMPONENT_GROUP_END);
    if (endIndex < 0) throw new Error('MSI template ComponentGroup end not found');
    xml = xml.slice(0, endIndex) + buildContextMenuBlock() + xml.slice(endIndex);
  }

  // 默认安装目录 D:\Program Files\FileUpdate\（幂等、可自愈）
  xml = ensureDefaultInstallDir(xml);

  const serviceBlock = buildServiceBlock();
  verifyServiceBlock(serviceBlock);

  // 已有补丁：rev 相同且结构自检通过就保留（幂等）；否则整体替换（自愈）。
  const existing = extractServiceBlock(xml);
  const existingRev = existing ? /rev=(\d+)/.exec(existing) : null;
  let keepExisting = false;
  if (existing && existingRev && Number(existingRev[1]) === PATCH_REV) {
    try {
      verifyServiceBlock(existing);
      keepExisting = true;
    } catch {
      keepExisting = false;
    }
  }

  if (!keepExisting) {
    const legacyBlockPattern = /[ \t]*<!--\s*FileUpdateServiceCustomAction[\s\S]*?<\/InstallExecuteSequence>[ \t]*\r?\n?/;
    if (existing && legacyBlockPattern.test(xml)) {
      xml = xml.replace(legacyBlockPattern, serviceBlock);
    } else {
      const groupIndex = xml.indexOf(COMPONENT_GROUP_START);
      if (groupIndex < 0) throw new Error('MSI ComponentGroup insertion point not found');
      xml = xml.slice(0, groupIndex) + serviceBlock + xml.slice(groupIndex);
    }
  }

  // 最终一致性校验：插入区域必须完整、顺序正确、且不会被模板预处理改写。
  // （整份模板里有 ${productName} 等正常占位符，所以只校验我们插入的片段。）
  const patchedBlock = extractServiceBlock(xml);
  if (!patchedBlock) throw new Error('MSI template patch verification failed: service block missing after patch');
  verifyServiceBlock(patchedBlock);
  verifyDefaultInstallDir(xml);
  return xml;
}

function main() {
  if (!fs.existsSync(TEMPLATE_PATH)) {
    throw new Error('MSI template not found: ' + TEMPLATE_PATH);
  }
  const xml = patchTemplate(fs.readFileSync(TEMPLATE_PATH, 'utf8'));
  fs.writeFileSync(TEMPLATE_PATH, xml, 'utf8');
  console.log('MSI template patched (rev=' + PATCH_REV + '): ' + TEMPLATE_PATH);
}

module.exports = {
  PATCH_REV,
  TEMPLATE_PATH,
  MSI_TARGET_MAX_LENGTH,
  TEMPLATE_HAZARDS,
  DEFAULT_INSTALL_DIR,
  DEFAULT_INSTALL_DIR_MARKER,
  INSTALL_SCRIPT_RELATIVE,
  UNINSTALL_SCRIPT_RELATIVE,
  assertTemplateSafe,
  simulateTemplatePreprocess,
  buildStopServiceCommand,
  buildKillProcessesCommand,
  buildVerifyStoppedCommand,
  buildServiceBlock,
  buildContextMenuBlock,
  buildDefaultInstallDirBlock,
  ensureDefaultInstallDir,
  verifyDefaultInstallDir,
  verifyServiceBlock,
  extractServiceBlock,
  patchTemplate,
};

if (require.main === module) {
  main();
}
