'use strict';

// electron-builder 的 MSI target 不读取 NSIS 的 installer.nsh。
// 在生成的 WiX 工程中追加：
// 1) HKLM 右键菜单（安装完成即有）
// 2) 安装/卸载 FileUpdateService 的自定义动作
const fs = require('node:fs');
const path = require('node:path');

const template = path.join(
  __dirname,
  '..',
  'node_modules',
  'app-builder-lib',
  'templates',
  'msi',
  'template.xml'
);

if (!fs.existsSync(template)) {
  throw new Error('MSI template not found: ' + template);
}

let xml = fs.readFileSync(template, 'utf8');

const contextMarker = '    <ComponentGroup Id="ProductComponents" Directory="APPLICATIONFOLDER">';
const contextEndMarker = '    </ComponentGroup>';

if (!xml.includes('FileUpdateContextMenuFile')) {
  const markerIndex = xml.indexOf(contextMarker);
  if (markerIndex < 0) throw new Error('MSI template insertion point not found');
  const endIndex = xml.indexOf(contextEndMarker, markerIndex);
  if (endIndex < 0) throw new Error('MSI template ComponentGroup end not found');

  const component = `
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
  xml = xml.slice(0, endIndex) + component + xml.slice(endIndex);
}

if (!xml.includes('FileUpdateServiceCustomAction')) {
  const serviceBlock = `
    <!-- FileUpdateServiceCustomAction: install-time service registration -->
    <CustomAction Id="SetInstallFileUpdateServiceData" Property="InstallFileUpdateService" Value="[APPLICATIONFOLDER]" />
    <CustomAction Id="InstallFileUpdateService"
      Directory="APPLICATIONFOLDER"
      ExeCommand="powershell.exe -NoProfile -ExecutionPolicy Bypass -File &quot;[CustomActionData]resources\\engine\\service\\install-service.ps1&quot;"
      Execute="deferred" Impersonate="no" Return="check" />
    <CustomAction Id="StopFileUpdateProcesses" Directory="TARGETDIR"
      ExeCommand="powershell.exe -NoProfile -Command &quot;Get-Process FileUpdate -ErrorAction SilentlyContinue | Stop-Process -Force&quot;"
      Execute="deferred" Impersonate="no" Return="ignore" />
    <CustomAction Id="SetUninstallFileUpdateServiceData" Property="UninstallFileUpdateService" Value="[APPLICATIONFOLDER]" />
    <CustomAction Id="UninstallFileUpdateService"
      Directory="APPLICATIONFOLDER"
      ExeCommand="powershell.exe -NoProfile -ExecutionPolicy Bypass -File &quot;[CustomActionData]resources\\engine\\service\\uninstall-service.ps1&quot;"
      Execute="deferred" Impersonate="no" Return="ignore" />
    <InstallExecuteSequence>
      <Custom Action="SetInstallFileUpdateServiceData" Before="InstallFileUpdateService">NOT Installed</Custom>
      <Custom Action="StopFileUpdateProcesses" Before="InstallFiles">NOT Installed</Custom>
      <Custom Action="InstallFileUpdateService" After="InstallFiles">NOT Installed</Custom>
      <Custom Action="SetUninstallFileUpdateServiceData" Before="UninstallFileUpdateService">Installed AND NOT UPGRADINGPRODUCTCODE</Custom>
      <Custom Action="UninstallFileUpdateService" Before="RemoveFiles">Installed AND NOT UPGRADINGPRODUCTCODE</Custom>
    </InstallExecuteSequence>
`;
  const groupIndex = xml.indexOf(contextMarker);
  if (groupIndex < 0) throw new Error('MSI ComponentGroup insertion point not found');
  xml = xml.slice(0, groupIndex) + serviceBlock + xml.slice(groupIndex);
}

fs.writeFileSync(template, xml, 'utf8');
console.log('MSI template patched: ' + template);
