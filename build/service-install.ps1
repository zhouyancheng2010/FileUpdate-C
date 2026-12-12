#Requires -Version 5.1
<#
.SYNOPSIS
    FileUpdate 服务安装 + 安装根/数据目录 ACL 加固 + 升级数据保全 + 版本一致性自检。

.DESCRIPTION
    由 NSIS（build/installer.nsh）或 MSI（scripts/patch-msi-template.js）在文件复制
    完成之后以管理员/SYSTEM 身份调用，也可以手动执行。策略见
    docs/安装与卸载安全策略.md。

    1.0.23 修复：
      1. ACL 不再用 icacls 逐步“先删 ACE 再删继承”。旧实现先递归删除 Users/
         Authenticated Users，再 `/inheritance:r /T`，一旦某个子文件的 ACL 只有
         继承 ACE，就会变成空 DACL（Windows 上连管理员都读不了）。现在用
         .NET ACL 一次性重建：保留所有非“普通用户可写”的现有 ACE（把继承 ACE
         固化为显式 ACE），只移除 Everyone/Authenticated Users/Users/INTERACTIVE
         的授权，再补 SYSTEM/Administrators（以及按策略的交互用户），最后写回。
         空 DACL / 无 WRITE_DAC 的目标会先 takeown 再重试。
      2. 升级不再重置配置：config.json 存在就原样保留；启动服务前后对
         webToken/sourceDir/outputDir/webPort/webBind/webEnabled 做快照比对，
         被引擎按 SYSTEM 配置目录重写时自动还原并重启服务一次。
      3. 版本一致性自检：resources\app.asar 里的 package.json 版本必须与
         FileUpdate.exe 的 ProductVersion（以及安装器传入的 -ExpectedVersion）
         一致，否则返回 6 —— 覆盖升级后 app.asar 仍是旧版本就属于这种情况。
      4. 停止服务改为多轮 Stop-Service + 等待 STOPPED + 结束进程 + 复核；
         停不下来直接失败，避免在文件被占用时继续写 ACL/注册服务。
      5. 旧版 ProgramData\FileUpdateService 只迁移（复制），不删除；升级备份
         （NSIS 或 MSI 写入的 FileUpdate-upgrade-backup）只补缺失项。

.PARAMETER InstallRoot
    安装根目录。默认由脚本位置推导（<root>\resources\engine\service）。

.PARAMETER ExpectedVersion
    安装器期望的版本（MSI/NSIS 传入，如 1.0.23 / 1.0.23.0）。用于版本一致性自检。

.PARAMETER DataAcl
    auto（默认）            有交互用户：SYSTEM/Administrators/该用户；
                            无交互用户：SYSTEM/Administrators（保留已有其他用户 ACE）。
    interactive-user        强制 SYSTEM/Administrators/交互用户（无则降级并告警）。
    users-read              SYSTEM/Administrators 完全控制，BUILTIN\Users 只读。
    admins-only / none      SYSTEM/Administrators 完全控制，其他用户无新增授权。
    group                   SYSTEM/Administrators + -DataAclGroup 指定组（Modify）。

.PARAMETER ImportCertificate
    ''（默认）按环境变量/注册表企业开关决定；1 显式导入；0 显式禁止。
    证书只写入 LocalMachine\Root 与 LocalMachine\TrustedPublisher。

.PARAMETER ProgramDataRoot
    ProgramData 根目录，默认 $env:ProgramData。测试时可指向临时目录。

.PARAMETER SkipService
    只做数据目录/ACL/证书/注册表准备工作，不停止、删除、创建、启动服务。

.PARAMETER SkipRegistration
    不写 HKLM\SOFTWARE\FileUpdate 元数据（测试用）。

.PARAMETER SkipLegacyMigration
    不扫描/迁移旧版 ProgramData\FileUpdateService 数据。

.PARAMETER AllowPathJobs
    显式允许 Web 路径任务（写 webAllowPathJobs=true + webAllowPathJobsConfigured=true）。
    默认不开启；桌面端/Web 端的开关属于应用层，这里只做安装期默认值。

.PARAMETER StopTimeoutSeconds
    单次等待服务进入 STOPPED 的超时（默认 45 秒）。

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File install-service.ps1

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File install-service.ps1 `
        -DataAcl admins-only -ImportCertificate 0

.NOTES
    退出码：0 成功；2 缺少服务二进制；3 服务未启动；（4）ACL/安全校验失败；
    5 安装根无效；6 版本一致性校验失败。
#>
[CmdletBinding()]
param(
    [string]$InstallRoot = '',
    [ValidateSet('auto', 'interactive-user', 'users-read', 'admins-only', 'group', 'none')]
    [string]$DataAcl = 'auto',
    [string]$DataAclUser = '',
    [string]$DataAclGroup = '',
    [ValidateSet('', '0', '1', 'true', 'false')]
    [string]$ImportCertificate = '',
    [string]$ProgramDataRoot = '',
    [string]$ExpectedVersion = '',
    [ValidateRange(5, 600)][int]$StopTimeoutSeconds = 45,
    [switch]$SkipService,
    [switch]$SkipRegistration,
    [switch]$SkipLegacyMigration,
    [switch]$AllowPathJobs
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

# 永久诊断 transcript：安装失败回滚时 data 目录会被删，必须写到 ProgramData。
try {
    $transcriptDir = Join-Path $env:ProgramData 'FileUpdate\logs'
    New-Item -ItemType Directory -Force -Path $transcriptDir | Out-Null
    Start-Transcript -Path (Join-Path $transcriptDir 'install-service.log') -Force | Out-Null
} catch { }

$script:ServiceName = 'FileUpdateService'
$script:SignerThumbprint = '61901A0CA21455F60A7A188EEC1E9AB0757788D5'
$script:LogFile = $null
# 这些 SID 代表“机器上任意本地用户”，默认从安装根/数据目录的显式 ACE 中移除。
$script:BroadUserSids = @('S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-4')
$script:OwnProcessNames = @('FileUpdate', 'FileUpdateCore', 'FileUpdateService')

function Write-Log {
    param(
        [Parameter(Mandatory = $true)][string]$Message,
        [ValidateSet('INFO', 'WARN', 'ERROR')][string]$Level = 'INFO'
    )
    $line = '[{0}] [{1}] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Level, $Message
    Write-Host $line
    if ($script:LogFile) {
        try { Add-Content -LiteralPath $script:LogFile -Value $line -Encoding UTF8 } catch { }
    }
}

function Get-WriteRightsMask {
    return [System.Security.AccessControl.FileSystemRights]'WriteData, AppendData, Delete, DeleteSubdirectoriesAndFiles, WriteAttributes, WriteExtendedAttributes, ChangePermissions, TakeOwnership'
}

function ConvertTo-SidString {
    param([Parameter(Mandatory = $true)]$Identity)
    try {
        if ($Identity -is [System.Security.Principal.SecurityIdentifier]) { return $Identity.Value }
        return ([System.Security.Principal.NTAccount]($Identity.ToString())).Translate([System.Security.Principal.SecurityIdentifier]).Value
    } catch { return '' }
}

function Test-ReparsePoint {
    param([Parameter(Mandatory = $true)][string]$Path)
    try {
        $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
        return (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)
    } catch { return $false }
}

# ============================================================================
# ACL：一次性重建，保留已有 ACE，绝不产生空 DACL
# ============================================================================

function New-FileSystemGrant {
    param(
        [Parameter(Mandatory = $true)][string]$Sid,
        [ValidateSet('FullControl', 'Modify', 'ReadAndExecute')][string]$Rights = 'FullControl'
    )
    return [pscustomobject]@{
        Sid    = $Sid
        Rights = [System.Security.AccessControl.FileSystemRights]$Rights
    }
}

function Get-ManagedSidList {
    param([object[]]$Grant)
    $sids = New-Object System.Collections.Generic.List[string]
    foreach ($g in $Grant) {
        if ($g -and $g.Sid -and -not $sids.Contains($g.Sid)) { $sids.Add($g.Sid) }
    }
    return $sids
}

function Test-AclNeedsHardening {
    <# 快速判定：空 DACL、缺少 SYSTEM/Administrators 写权限、普通用户可写 → 需要重建 #>
    param($Acl, [string[]]$RemovableSids)
    if (-not $Acl) { return $true }
    $rules = @($Acl.Access)
    if ($rules.Count -eq 0) { return $true }
    $mask = Get-WriteRightsMask
    $hasSystem = $false
    $hasAdmins = $false
    foreach ($rule in $rules) {
        if ($rule.AccessControlType -ne 'Allow') { continue }
        $sid = ConvertTo-SidString $rule.IdentityReference
        if (-not $sid) { continue }
        if (($rule.FileSystemRights -band $mask) -eq 0) { continue }
        if ($sid -eq 'S-1-5-18') { $hasSystem = $true; continue }
        if ($sid -eq 'S-1-5-32-544') { $hasAdmins = $true; continue }
        if ($RemovableSids -contains $sid) { return $true }
    }
    if (-not $hasSystem -or -not $hasAdmins) { return $true }
    return $false
}

function New-HardenedAclObject {
    <#
      以现有 ACL 为基础重建：
        * 保留所有“不属于需要移除的普通用户 SID”的 ACE（把继承 ACE 固化为显式 ACE）；
        * 移除 Everyone/Authenticated Users/Users/INTERACTIVE 以及被管理 SID 的旧授权；
        * 补上本次策略要求的授权（SYSTEM/Administrators 永远在列表里）。
      整个过程在内存里完成，最后一次性 Set-Acl；磁盘上任何时刻都不会出现空 DACL。
    #>
    param(
        [Parameter(Mandatory = $true)]$ExistingAcl,
        [Parameter(Mandatory = $true)][object[]]$Grant,
        [Parameter(Mandatory = $true)][bool]$IsDirectory
    )
    $managed = Get-ManagedSidList -Grant $Grant
    $removeSids = New-Object System.Collections.Generic.List[string]
    foreach ($sid in $script:BroadUserSids) { if (-not $removeSids.Contains($sid)) { $removeSids.Add($sid) } }
    foreach ($sid in $managed) { if (-not $removeSids.Contains($sid)) { $removeSids.Add($sid) } }

    # 目录必须用 DirectorySecurity（允许 OI/CI 继承标志），文件必须用 FileSecurity
    # （.NET 对文件 ACL 设置继承标志会抛“没有可以设置的标志”）。
    if ($IsDirectory) {
        $result = New-Object System.Security.AccessControl.DirectorySecurity
    } else {
        $result = New-Object System.Security.AccessControl.FileSecurity
    }
    $result.SetAccessRuleProtection($true, $false)

    $kept = 0
    foreach ($rule in @($ExistingAcl.Access)) {
        try {
            $sid = ConvertTo-SidString $rule.IdentityReference
            if ($sid -and $removeSids.Contains($sid)) { continue }
            $inheritFlags = $rule.InheritanceFlags
            $propagationFlags = $rule.PropagationFlags
            if (-not $IsDirectory) {
                $inheritFlags = [System.Security.AccessControl.InheritanceFlags]::None
                $propagationFlags = [System.Security.AccessControl.PropagationFlags]::None
            }
            $newRule = New-Object System.Security.AccessControl.FileSystemAccessRule(
                $rule.IdentityReference, $rule.FileSystemRights, $inheritFlags,
                $propagationFlags, $rule.AccessControlType)
            $result.AddAccessRule($newRule)
            $kept++
        } catch {
            Write-Log ("保留原有 ACE 失败（{0}）：{1}" -f $rule.IdentityReference, $_.Exception.Message) 'WARN'
        }
    }

    foreach ($g in $Grant) {
        $inherit = [System.Security.AccessControl.InheritanceFlags]::None
        if ($IsDirectory) {
            $inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
        }
        $sidRef = New-Object System.Security.Principal.SecurityIdentifier($g.Sid)
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
            $sidRef, $g.Rights, $inherit, [System.Security.AccessControl.PropagationFlags]::None,
            [System.Security.AccessControl.AccessControlType]::Allow)
        $result.AddAccessRule($rule)
    }

    # 兜底：任何情况下都必须保留 SYSTEM + Administrators 完全控制，绝不写空 DACL。
    if (@($result.Access).Count -eq 0) {
        foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) {
            $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
                (New-Object System.Security.Principal.SecurityIdentifier($sid)),
                [System.Security.AccessControl.FileSystemRights]::FullControl,
                [System.Security.AccessControl.InheritanceFlags]::None,
                [System.Security.AccessControl.PropagationFlags]::None,
                [System.Security.AccessControl.AccessControlType]::Allow)
            $result.AddAccessRule($rule)
        }
    }

    return [pscustomobject]@{ Acl = $result; Kept = $kept; Removed = $removeSids }
}

function Set-HardenedAclObject {
    <# 写回 DACL；失败（空 DACL / 没有 WRITE_DAC）时先 takeown 取得所有权再重试一次。 #>
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)]$Acl
    )
    try {
        Set-Acl -LiteralPath $Path -AclObject $Acl -ErrorAction Stop
        return $true
    } catch {
        Write-Log ("Set-Acl 失败，尝试接管所有权后重试：{0}（{1}）" -f $Path, $_.Exception.Message) 'WARN'
    }
    try {
        & takeown.exe /F $Path /A | Out-Null
    } catch { }
    try {
        Set-Acl -LiteralPath $Path -AclObject $Acl -ErrorAction Stop
        return $true
    } catch {
        Write-Log ("重建 ACL 失败：{0}（{1}）" -f $Path, $_.Exception.Message) 'ERROR'
        return $false
    }
}

function Test-ObjectAclHealthy {
    <# 复核：DACL 非空、SYSTEM/Administrators 有写权限、没有普通用户可写 ACE。 #>
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [string[]]$RemovableSids = @()
    )
    try {
        $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
    } catch { return $false }
    $rules = @($acl.Access)
    if ($rules.Count -eq 0) { return $false }
    $mask = Get-WriteRightsMask
    $hasSystem = $false
    $hasAdmins = $false
    foreach ($rule in $rules) {
        if ($rule.AccessControlType -ne 'Allow') { continue }
        $sid = ConvertTo-SidString $rule.IdentityReference
        if (-not $sid) { continue }
        if (($rule.FileSystemRights -band $mask) -eq 0) { continue }
        if ($sid -eq 'S-1-5-18') { $hasSystem = $true; continue }
        if ($sid -eq 'S-1-5-32-544') { $hasAdmins = $true; continue }
        if ($RemovableSids -contains $sid) { return $false }
    }
    return ($hasSystem -and $hasAdmins)
}

function Set-HardenedAcl {
    <#
      对目录（可选递归）应用加固 ACL。手写遍历：不跟随重解析点，逐个对象
      先判定是否需要处理，避免对成千上万个已合规文件做无谓写入。
    #>
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][object[]]$Grant,
        [switch]$Recurse,
        [string]$Label = ''
    )
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    $resolved = (Get-Item -LiteralPath $Path -Force).FullName
    $removable = @($script:BroadUserSids) + @(Get-ManagedSidList -Grant $Grant)
    $stats = [ordered]@{ Checked = 0; Changed = 0; Skipped = 0; Failed = 0; ReparseSkipped = 0 }

    $pending = New-Object System.Collections.Generic.Queue[string]
    $pending.Enqueue($resolved)
    while ($pending.Count -gt 0) {
        $current = $pending.Dequeue()
        $isDirectory = $false
        try {
            $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop
            $isDirectory = [bool]$item.PSIsContainer
        } catch {
            $stats.Failed++
            continue
        }
        if ($current -ne $resolved -and (Test-ReparsePoint $current)) {
            $stats.ReparseSkipped++
            continue
        }
        $stats.Checked++
        $acl = $null
        try { $acl = Get-Acl -LiteralPath $current -ErrorAction Stop } catch { }
        if ($acl -and -not (Test-AclNeedsHardening -Acl $acl -RemovableSids $removable)) {
            $stats.Skipped++
        } else {
            $built = New-HardenedAclObject -ExistingAcl $acl -Grant $Grant -IsDirectory $isDirectory
            if (Set-HardenedAclObject -Path $current -Acl $built.Acl) {
                $stats.Changed++
            } else {
                $stats.Failed++
            }
        }
        if ($Recurse -and $isDirectory -and -not (Test-ReparsePoint $current)) {
            try {
                foreach ($child in @(Get-ChildItem -LiteralPath $current -Force -ErrorAction SilentlyContinue)) {
                    if ($child) { $pending.Enqueue($child.FullName) }
                }
            } catch { }
        }
    }

    Write-Log ("ACL {0}：检查 {1}，重建 {2}，已合规跳过 {3}，重解析点跳过 {4}，失败 {5}" -f `
            $(if ($Label) { $Label } else { $resolved }), $stats.Checked, $stats.Changed, $stats.Skipped, $stats.ReparseSkipped, $stats.Failed)
    return ($stats.Failed -eq 0)
}

function Test-NoBroadWrite {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    $acl = Get-Acl -LiteralPath $Path
    $mask = Get-WriteRightsMask
    foreach ($ace in $acl.Access) {
        if ($ace.AccessControlType -ne 'Allow') { continue }
        $sid = ConvertTo-SidString $ace.IdentityReference
        if (-not $sid) { continue }
        if ($script:BroadUserSids -notcontains $sid) { continue }
        if (($ace.FileSystemRights -band $mask) -ne 0) { return $false }
    }
    return $true
}

function Test-AceForSid {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Sid,
        [switch]$RequireWrite
    )
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    $acl = Get-Acl -LiteralPath $Path
    $mask = Get-WriteRightsMask
    foreach ($ace in $acl.Access) {
        if ($ace.AccessControlType -ne 'Allow') { continue }
        if ((ConvertTo-SidString $ace.IdentityReference) -ne $Sid) { continue }
        if ($RequireWrite -and (($ace.FileSystemRights -band $mask) -eq 0)) { continue }
        return $true
    }
    return $false
}

# ============================================================================
# 交互用户
# ============================================================================

function Get-InteractiveUserSid {
    param([string]$ExplicitAccount = '')
    $candidates = New-Object System.Collections.Generic.List[string]
    if ($ExplicitAccount) { $candidates.Add($ExplicitAccount) }
    try {
        $computerSystem = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction Stop
        if ($computerSystem -and $computerSystem.UserName) { $candidates.Add([string]$computerSystem.UserName) }
    } catch { }
    if ($candidates.Count -eq 0) {
        try {
            $explorer = Get-CimInstance -ClassName Win32_Process -Filter "Name='explorer.exe'" -ErrorAction Stop | Select-Object -First 1
            if ($explorer) {
                $owner = Invoke-CimMethod -InputObject $explorer -MethodName GetOwner -ErrorAction Stop
                if ($owner -and $owner.User) { $candidates.Add(('{0}\{1}' -f $owner.Domain, $owner.User)) }
            }
        } catch { }
    }
    foreach ($candidate in $candidates) {
        if (-not $candidate) { continue }
        if ($candidate -match '\\(SYSTEM|LOCAL SERVICE|NETWORK SERVICE)$') {
            Write-Log ("忽略非交互账户：{0}" -f $candidate) 'WARN'
            continue
        }
        $sid = ''
        try { $sid = (New-Object System.Security.Principal.NTAccount($candidate)).Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { }
        if ($sid -and $sid -ne 'S-1-5-18') { return $sid }
    }
    return ''
}

# ============================================================================
# 迁移 / 升级备份
# ============================================================================

function Test-FileUpdateDataDirectory {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    $configPath = Join-Path $Path 'config.json'
    if (-not (Test-Path -LiteralPath $configPath)) { return $false }
    try {
        $config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch { return $false }
    if (-not $config) { return $false }
    $names = @($config.PSObject.Properties | ForEach-Object { $_.Name })
    foreach ($key in @('webPort', 'webBind', 'sourceDir', 'outputDir', 'webEnabled', 'webToken', 'autoStartWatch')) {
        if ($names -contains $key) { return $true }
    }
    return $false
}

function Restore-UpgradeBackup {
    <#
      覆盖安装：旧版卸载器/旧数据位置可能丢了 config.json。安装器在文件复制前把
      旧 data 备份到 <安装根>\..\FileUpdate-upgrade-backup（NSIS）或
      %ProgramData%\FileUpdate\upgrade-backup（MSI）。这里在 ACL 加固之后补回
      缺失项，不覆盖已存在的配置。
    #>
    $candidates = New-Object System.Collections.Generic.List[string]
    $candidates.Add((Join-Path (Split-Path -Parent $script:InstallRootPath) 'FileUpdate-upgrade-backup'))
    $candidates.Add((Join-Path $script:ProgramDataRoot 'FileUpdate\upgrade-backup'))
    try {
        $uninstallRoots = @(
            'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
            'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
        )
        $entries = @(Get-ItemProperty -Path $uninstallRoots -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -like 'FileUpdate*' -and $_.InstallLocation })
        foreach ($entry in $entries) {
            $oldRoot = [IO.Path]::GetFullPath([string]$entry.InstallLocation).TrimEnd('\', '/')
            if ($oldRoot.Length -le 3) { continue }
            $candidates.Add((Join-Path (Split-Path -Parent $oldRoot) 'FileUpdate-upgrade-backup'))
        }
    } catch { }

    $restored = $false
    foreach ($candidate in ($candidates | Select-Object -Unique)) {
        if (-not $candidate -or -not (Test-Path -LiteralPath $candidate)) { continue }
        if (Test-ReparsePoint $candidate) {
            Write-Log ("升级备份是重解析点，拒绝恢复：{0}" -f $candidate) 'WARN'
            continue
        }
        if (-not (Test-NoBroadWrite $candidate)) {
            Write-Log ("升级备份对普通用户可写，拒绝恢复：{0}" -f $candidate) 'WARN'
            continue
        }
        if (-not (Test-Path -LiteralPath (Join-Path $candidate 'config.json'))) {
            Write-Log ("升级备份缺少 config.json，跳过：{0}" -f $candidate) 'WARN'
            continue
        }
        if (Test-Path -LiteralPath (Join-Path $script:DataDirPath 'config.json')) {
            try { Remove-Item -LiteralPath $candidate -Recurse -Force -ErrorAction Stop } catch { }
            Write-Log ("当前数据目录完整，已清理升级备份：{0}" -f $candidate)
            continue
        }
        New-Item -ItemType Directory -Force -Path $script:DataDirPath | Out-Null
        foreach ($name in @('config.json', 'history.json')) {
            $source = Join-Path $candidate $name
            $target = Join-Path $script:DataDirPath $name
            if ((Test-Path -LiteralPath $source) -and -not (Test-Path -LiteralPath $target)) {
                try {
                    Copy-Item -LiteralPath $source -Destination $target -Force -ErrorAction Stop
                } catch {
                    Write-Log ("恢复 {0} 失败：{1}" -f $name, $_.Exception.Message) 'WARN'
                }
            }
        }
        foreach ($name in @('logs', 'resume', 'web-uploads')) {
            $source = Join-Path $candidate $name
            $target = Join-Path $script:DataDirPath $name
            if ((Test-Path -LiteralPath $source) -and -not (Test-Path -LiteralPath $target)) {
                try {
                    Copy-Item -LiteralPath $source -Destination $target -Recurse -Force -ErrorAction Stop
                } catch {
                    Write-Log ("恢复 {0} 失败：{1}" -f $name, $_.Exception.Message) 'WARN'
                }
            }
        }
        Write-Log ("已从升级备份恢复数据：{0}" -f $candidate) 'WARN'
        try { Remove-Item -LiteralPath $candidate -Recurse -Force -ErrorAction Stop } catch { }
        $restored = $true
    }
    return $restored
}

# ============================================================================
# 版本一致性
# ============================================================================

function Normalize-VersionText {
    param([string]$Version)
    if (-not $Version) { return '' }
    $text = [string]$Version
    $match = [regex]::Match($text, '(\d+)\.(\d+)\.(\d+)')
    if (-not $match.Success) { return '' }
    return ('{0}.{1}.{2}' -f [int]$match.Groups[1].Value, [int]$match.Groups[2].Value, [int]$match.Groups[3].Value)
}

function Get-AppAsarPackageVersion {
    <#
      读取 app.asar 里 package.json 的 version。
      布局：uint32(4) | uint32 headerSize | 头部 JSON | 文件数据，dataStart = 8 + headerSize。
      头部 JSON 在两种实现里的起点不同（Electron 33 起前面多一个 uint32 长度字段，
      实际 JSON 从偏移 16 开始），这里两种都尝试，解析不出来就返回 ''（不误判）。
    #>
    param([Parameter(Mandatory = $true)][string]$AsarPath)
    if (-not (Test-Path -LiteralPath $AsarPath)) { return '' }
    $stream = $null
    try {
        $stream = [IO.File]::Open($AsarPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
        $reader = New-Object IO.BinaryReader($stream)
        $null = $reader.ReadUInt32()
        $headerSize = [int64]$reader.ReadUInt32()
        if ($headerSize -le 0 -or $headerSize -gt 64MB) { return '' }
        $prefixLength = [int](8 + $headerSize)
        $stream.Position = 0
        $prefix = $reader.ReadBytes($prefixLength)
        if ($prefix.Length -lt $prefixLength) { return '' }

        $header = $null
        $candidates = @(
            @{ Start = 8; Length = $headerSize },
            @{ Start = 16; Length = [int64][BitConverter]::ToUInt32($prefix, 12) }
        )
        foreach ($candidate in $candidates) {
            $start = [int64]$candidate.Start
            $length = [int64]$candidate.Length
            if ($length -le 0 -or ($start + $length) -gt $prefix.Length) { continue }
            try {
                $parsed = [Text.Encoding]::UTF8.GetString($prefix, [int]$start, [int]$length) | ConvertFrom-Json
            } catch { continue }
            if ($parsed -and ($parsed.PSObject.Properties.Name -contains 'files')) { $header = $parsed; break }
        }
        if (-not $header) { return '' }

        $entry = $header.files.'package.json'
        if (-not $entry) { return '' }
        $size = [int64]$entry.size
        $offset = [int64]$entry.offset
        if ($size -le 0 -or $size -gt 4MB) { return '' }
        $stream.Position = 8 + $headerSize + $offset
        $bytes = $reader.ReadBytes([int]$size)
        if ($bytes.Length -lt $size) { return '' }
        $package = ([Text.Encoding]::UTF8.GetString($bytes)) | ConvertFrom-Json
        if ($package -and ($package.PSObject.Properties.Name -contains 'version')) { return [string]$package.version }
        return ''
    } catch {
        return ''
    } finally {
        if ($stream) { try { $stream.Dispose() } catch { } }
    }
}

function Test-InstallVersionConsistency {
    <# 主程序 PE 版本 vs app.asar 内 package.json 版本 vs 安装器期望版本 #>
    param(
        [Parameter(Mandatory = $true)][string]$Root,
        [string]$Expected = ''
    )
    $result = [ordered]@{
        Ok           = $true
        ExeVersion   = ''
        AsarVersion  = ''
        Expected     = (Normalize-VersionText $Expected)
        Messages     = @()
    }
    $exePath = Join-Path $Root 'FileUpdate.exe'
    $asarPath = Join-Path $Root 'resources\app.asar'
    if (-not (Test-Path -LiteralPath $exePath)) {
        $result.Ok = $false
        $result.Messages += ("缺少主程序：{0}" -f $exePath)
    } else {
        try { $result.ExeVersion = Normalize-VersionText ((Get-Item -LiteralPath $exePath).VersionInfo.ProductVersion) } catch { }
    }
    if (-not (Test-Path -LiteralPath $asarPath)) {
        $result.Ok = $false
        $result.Messages += ("缺少前端包：{0}" -f $asarPath)
    } else {
        $result.AsarVersion = Normalize-VersionText (Get-AppAsarPackageVersion -AsarPath $asarPath)
        if (-not $result.AsarVersion) {
            $result.Messages += '无法从 app.asar 解析版本，跳过 app.asar 版本比对（不视为失败）'
        }
    }
    if ($result.ExeVersion -and $result.AsarVersion -and $result.ExeVersion -ne $result.AsarVersion) {
        $result.Ok = $false
        $result.Messages += ("主程序版本 {0} 与 app.asar 版本 {1} 不一致：升级时文件被占用，安装不完整" -f $result.ExeVersion, $result.AsarVersion)
    }
    if ($result.Expected) {
        if ($result.ExeVersion -and $result.ExeVersion -ne $result.Expected) {
            $result.Ok = $false
            $result.Messages += ("主程序版本 {0} 与安装器期望版本 {1} 不一致" -f $result.ExeVersion, $result.Expected)
        }
        if ($result.AsarVersion -and $result.AsarVersion -ne $result.Expected) {
            $result.Ok = $false
            $result.Messages += ("app.asar 版本 {0} 与安装器期望版本 {1} 不一致" -f $result.AsarVersion, $result.Expected)
        }
    }
    return [pscustomobject]$result
}

function Get-RunningWebVersion {
    param([int]$Port)
    try {
        $response = Invoke-RestMethod -Uri ('http://127.0.0.1:{0}/api/health' -f $Port) -TimeoutSec 3 -ErrorAction Stop
        if ($response -and ($response.PSObject.Properties.Name -contains 'version')) {
            return [string]$response.version
        }
        return ''
    } catch {
        return ''
    }
}

# ============================================================================
# 配置保全
# ============================================================================

function Get-ConfigSnapshot {
    param([Parameter(Mandatory = $true)][string]$ConfigPath)
    if (-not (Test-Path -LiteralPath $ConfigPath)) { return $null }
    try {
        $raw = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8
        $config = $raw | ConvertFrom-Json
    } catch {
        return [pscustomobject]@{ ParseError = $_.Exception.Message; Raw = $null; Values = $null }
    }
    if (-not $config) { return $null }
    $values = [ordered]@{}
    foreach ($key in @('webToken', 'sourceDir', 'outputDir', 'webPort', 'webBind', 'webEnabled', 'autoStartWatch')) {
        if ($config.PSObject.Properties.Name -contains $key) { $values[$key] = $config.$key }
    }
    return [pscustomobject]@{ ParseError = ''; Raw = $raw; Values = $values }
}

function ConvertTo-ConfigComparableValue {
    param([string]$Key, $Value)
    if ($Key -eq 'sourceDir' -or $Key -eq 'outputDir') { return ([string]$Value).TrimEnd('\', '/').ToLowerInvariant() }
    if ($Key -eq 'webPort') { return [string]([int]$Value) }
    return [string]$Value
}

function Get-ConfigSignature {
    param($Snapshot)
    if (-not $Snapshot -or -not $Snapshot.Values) { return '' }
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($key in $Snapshot.Values.Keys) {
        $parts.Add(($key + '=' + (ConvertTo-ConfigComparableValue -Key $key -Value $Snapshot.Values[$key])))
    }
    return ($parts -join '|')
}

function Get-ConfigChangedKeys {
    param($Before, $After)
    $changed = New-Object System.Collections.Generic.List[string]
    if (-not $Before -or -not $Before.Values -or -not $After -or -not $After.Values) { return $changed }
    foreach ($key in $Before.Values.Keys) {
        if (-not $After.Values.Contains($key)) { $changed.Add($key); continue }
        $beforeValue = ConvertTo-ConfigComparableValue -Key $key -Value $Before.Values[$key]
        $afterValue = ConvertTo-ConfigComparableValue -Key $key -Value $After.Values[$key]
        if ($beforeValue -ne $afterValue) { $changed.Add($key) }
    }
    return $changed
}

function Get-TreeItemsNoReparse {
    <# 手写遍历（不跟随重解析点），上限 MaxItems，用于 ACL 复核。 #>
    param([Parameter(Mandatory = $true)][string]$Root, [int]$MaxItems = 5000)
    $items = New-Object System.Collections.Generic.List[object]
    $pending = New-Object System.Collections.Generic.Queue[string]
    $pending.Enqueue($Root)
    while ($pending.Count -gt 0 -and $items.Count -lt $MaxItems) {
        $current = $pending.Dequeue()
        $children = @()
        try { $children = @(Get-ChildItem -LiteralPath $current -Force -ErrorAction SilentlyContinue) } catch { }
        foreach ($child in $children) {
            if (-not $child) { continue }
            if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
            $items.Add($child)
            if ($items.Count -ge $MaxItems) { break }
            if ($child.PSIsContainer) { $pending.Enqueue($child.FullName) }
        }
    }
    return $items
}

# ============================================================================
# 证书
# ============================================================================

function Test-CertificateImportRequested {
    param([string]$Explicit)
    if ($Explicit -eq '1' -or $Explicit -eq 'true') { return @{ Enabled = $true; Source = 'parameter' } }
    if ($Explicit -eq '0' -or $Explicit -eq 'false') { return @{ Enabled = $false; Source = 'parameter-disabled' } }
    if ($env:FILEUPDATE_IMPORT_CERT -and ($env:FILEUPDATE_IMPORT_CERT -in @('1', 'true', 'yes'))) {
        return @{ Enabled = $true; Source = 'environment' }
    }
    try {
        $value = (Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\FileUpdate\Installer' `
                -Name 'ImportSelfSignedCert' -ErrorAction Stop).ImportSelfSignedCert
        if ([int]$value -eq 1) { return @{ Enabled = $true; Source = 'registry' } }
    } catch { }
    return @{ Enabled = $false; Source = 'default' }
}

function Invoke-CertificatePolicy {
    param([Parameter(Mandatory = $true)]$Policy)
    $certificatePath = Join-Path $script:InstallRootPath 'resources\cert\FileUpdate-SelfSigned.cer'
    if (-not $Policy.Enabled) {
        Write-Log ("跳过自签名证书导入（来源：{0}）。默认不修改机器根存储；" -f $Policy.Source) 'WARN'
        Write-Log '  企业/离线环境需要消除“未知发布者”时，可用 -ImportCertificate 1、' 'WARN'
        Write-Log '  FILEUPDATE_IMPORT_CERT=1 或 HKLM\SOFTWARE\FileUpdate\Installer\ImportSelfSignedCert=1 显式开启。' 'WARN'
        return $true
    }
    if (-not (Test-Path -LiteralPath $certificatePath)) {
        Write-Log ("证书文件不存在：{0}" -f $certificatePath) 'WARN'
        return $true
    }
    try {
        $certificate = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($certificatePath)
    } catch {
        Write-Log ("证书读取失败：{0}" -f $_.Exception.Message) 'WARN'
        return $true
    }
    if ($certificate.Thumbprint -ne $script:SignerThumbprint) {
        Write-Log ("证书指纹不符（期望 {0}，实际 {1}），拒绝导入" -f $script:SignerThumbprint, $certificate.Thumbprint) 'ERROR'
        return $false
    }
    & certutil.exe -addstore -f Root $certificatePath | Out-Null
    $rootExit = $LASTEXITCODE
    & certutil.exe -addstore -f TrustedPublisher $certificatePath | Out-Null
    $publisherExit = $LASTEXITCODE
    if ($rootExit -ne 0 -or $publisherExit -ne 0) {
        Write-Log ("证书导入失败（Root={0}, TrustedPublisher={1}）" -f $rootExit, $publisherExit) 'WARN'
        return $true
    }
    Write-Log ("已按显式策略导入自签名证书 {0} 到 LocalMachine Root/TrustedPublisher（不写 CurrentUser）" -f $certificate.Thumbprint)
    try {
        if (-not $SkipRegistration) {
            $key = 'HKLM:\SOFTWARE\FileUpdate\Installer'
            New-Item -Path $key -Force | Out-Null
            Set-ItemProperty -LiteralPath $key -Name 'CertImported' -Value 1 -Type DWord
        }
    } catch { }
    return $true
}

# ============================================================================
# 服务
# ============================================================================

function Get-FileUpdateProcesses {
    $list = New-Object System.Collections.Generic.List[object]
    foreach ($name in $script:OwnProcessNames) {
        try {
            foreach ($item in @(Get-Process -Name $name -ErrorAction SilentlyContinue)) {
                if (-not $item) { continue }
                # 已退出但句柄未释放的僵尸进程仍会被 Get-Process 列出，不能当成
                # “仍在运行”，否则安装/卸载会误判并中止。
                $exited = $false
                try { $exited = [bool]$item.HasExited } catch { }
                if (-not $exited) { $list.Add($item) }
            }
        } catch { }
    }
    try {
        foreach ($item in @(Get-Process -Name 'javaw' -ErrorAction SilentlyContinue)) {
            if (-not $item) { continue }
            $exited = $false
            try { $exited = [bool]$item.HasExited } catch { }
            if ($exited) { continue }
            $path = ''
            try { $path = [string]$item.Path } catch { }
            if ($path -and ($path -like '*\resources\engine\service\javaw.exe')) { $list.Add($item) }
        }
    } catch { }
    return $list
}

function Wait-FileUpdateProcessesGone {
    param([int]$TimeoutSeconds = 20)
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if (@(Get-FileUpdateProcesses).Count -eq 0) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return (@(Get-FileUpdateProcesses).Count -eq 0)
}

function Stop-FileUpdateServiceAndProcesses {
    param([int]$TimeoutSeconds = 45, [int]$Attempts = 2)
    for ($attempt = 1; $attempt -le $Attempts; $attempt++) {
        $service = Get-Service -Name $script:ServiceName -ErrorAction SilentlyContinue
        if ($service -and $service.Status -ne 'Stopped') {
            Write-Log ("停止服务 {0}（当前 {1}，第 {2}/{3} 轮）" -f $script:ServiceName, $service.Status, $attempt, $Attempts)
            try { Stop-Service -Name $script:ServiceName -Force -ErrorAction Stop } catch {
                Write-Log ("Stop-Service 失败：{0}" -f $_.Exception.Message) 'WARN'
            }
            $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
            while ((Get-Date) -lt $deadline) {
                try { $service.Refresh() } catch { }
                if ($service.Status -eq 'Stopped') { break }
                Start-Sleep -Milliseconds 500
            }
            try { $service.Refresh() } catch { }
            Write-Log ("服务状态：{0}" -f $service.Status)
        }
        $procs = @(Get-FileUpdateProcesses)
        if ($procs.Count -gt 0) {
            Write-Log ("结束 FileUpdate 相关进程 × {0}" -f $procs.Count)
            foreach ($proc in $procs) {
                try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
            }
        }
        if (Wait-FileUpdateProcessesGone -TimeoutSeconds 15) {
            $service = Get-Service -Name $script:ServiceName -ErrorAction SilentlyContinue
            if (-not $service -or $service.Status -eq 'Stopped') { return $true }
        }
        Start-Sleep -Seconds 2
    }
    $service = Get-Service -Name $script:ServiceName -ErrorAction SilentlyContinue
    if ($service -and $service.Status -ne 'Stopped') {
        Write-Log ("服务仍为 {0}" -f $service.Status) 'ERROR'
        return $false
    }
    if (@(Get-FileUpdateProcesses).Count -gt 0) {
        Write-Log '仍有 FileUpdate 进程未退出' 'ERROR'
        return $false
    }
    return $true
}

function Remove-FileUpdateService {
    if (-not (Stop-FileUpdateServiceAndProcesses -TimeoutSeconds $StopTimeoutSeconds -Attempts 2)) {
        Write-Log '旧服务/进程无法停止，无法替换服务二进制' 'ERROR'
        return $false
    }
    for ($attempt = 1; $attempt -le 10; $attempt++) {
        $service = Get-Service -Name $script:ServiceName -ErrorAction SilentlyContinue
        if (-not $service) { return $true }
        & sc.exe delete $script:ServiceName | Out-Null
        Start-Sleep -Milliseconds 800
    }
    return ($null -eq (Get-Service -Name $script:ServiceName -ErrorAction SilentlyContinue))
}

function Install-FileUpdateService {
    param([Parameter(Mandatory = $true)][string]$BinaryPath)
    if (-not (Remove-FileUpdateService)) {
        Write-Log '旧服务无法删除（可能仍被占用）' 'ERROR'
        return $false
    }
    $created = $false
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            New-Service -Name $script:ServiceName -BinaryPathName ('"' + $BinaryPath + '"') `
                -DisplayName 'FileUpdate 文件下载服务' -StartupType Automatic -ErrorAction Stop | Out-Null
            $created = $true
            break
        } catch {
            Write-Log ("New-Service 第 {0} 次失败：{1}" -f $attempt, $_.Exception.Message) 'WARN'
            Start-Sleep -Milliseconds 800
        }
    }
    if (-not $created) { return $false }
    & sc.exe description $script:ServiceName 'FileUpdate C++ 文件下载与目录监控服务（SCM 自动重启守护）' | Out-Null
    & sc.exe failure $script:ServiceName reset= 86400 actions= restart/5000/restart/10000/restart/30000 | Out-Null
    for ($attempt = 0; $attempt -lt 6; $attempt++) {
        try {
            Start-Service -Name $script:ServiceName -ErrorAction Stop
            break
        } catch {
            Write-Log ("Start-Service 第 {0} 次失败：{1}" -f ($attempt + 1), $_.Exception.Message) 'WARN'
            Start-Sleep -Seconds 2
        }
    }
    $service = Get-Service -Name $script:ServiceName -ErrorAction SilentlyContinue
    if (-not $service -or $service.Status -ne 'Running') {
        Write-Log ("服务未运行，当前状态：{0}" -f $(if ($service) { $service.Status } else { 'Missing' })) 'ERROR'
        return $false
    }
    Write-Log 'FileUpdateService 已注册并启动'
    return $true
}

function Restart-FileUpdateService {
    try {
        Stop-Service -Name $script:ServiceName -Force -ErrorAction Stop
    } catch {
        Write-Log ("重启前停止服务失败：{0}" -f $_.Exception.Message) 'WARN'
    }
    try {
        Start-Service -Name $script:ServiceName -ErrorAction Stop
        return $true
    } catch {
        Write-Log ("重启服务失败：{0}" -f $_.Exception.Message) 'ERROR'
        return $false
    }
}

# ============================================================================
# 0. 路径与安装根校验
# ============================================================================

$scriptDir = [IO.Path]::GetFullPath($PSScriptRoot)
if (-not $InstallRoot) {
    $InstallRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $scriptDir))
}
$script:InstallRootPath = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\', '/')
if (-not $script:InstallRootPath -or $script:InstallRootPath.Length -le 3) {
    Write-Error "安装根无效：$InstallRoot"
    exit 5
}
if (-not $ProgramDataRoot) { $ProgramDataRoot = $env:ProgramData }
$script:ProgramDataRoot = [IO.Path]::GetFullPath($ProgramDataRoot).TrimEnd('\', '/')

$dataDir = Join-Path $script:InstallRootPath 'data'
$configPath = Join-Path $dataDir 'config.json'
$logsDir = Join-Path $dataDir 'logs'
$serviceDir = Join-Path $script:InstallRootPath 'resources\engine\service'
$serviceBinary = Join-Path $serviceDir 'javaw.exe'

Write-Host ''
Write-Log '========== FileUpdate 安装/ACL 加固开始 =========='
Write-Log ("安装根：{0}" -f $script:InstallRootPath)
Write-Log ("数据目录：{0}" -f $dataDir)
Write-Log ("ProgramData 根：{0}" -f $script:ProgramDataRoot)
if ($ExpectedVersion) { Write-Log ("安装器期望版本：{0}" -f $ExpectedVersion) }

if (-not (Test-Path -LiteralPath $script:InstallRootPath)) {
    Write-Log ("安装根不存在：{0}" -f $script:InstallRootPath) 'ERROR'
    exit 5
}
if (-not $SkipService -and -not (Test-Path -LiteralPath $serviceBinary)) {
    Write-Log ("服务二进制不存在：{0}" -f $serviceBinary) 'ERROR'
    exit 2
}

$existingConfig = Get-ConfigSnapshot -ConfigPath $configPath
$isUpgrade = ($null -ne $existingConfig) -or (Test-Path -LiteralPath 'HKLM:\SOFTWARE\FileUpdate')

New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
New-Item -ItemType Directory -Force -Path $logsDir | Out-Null
$script:LogFile = Join-Path $logsDir 'install.log'
if (Test-Path -LiteralPath $script:LogFile) {
    $size = (Get-Item -LiteralPath $script:LogFile).Length
    if ($size -gt 2MB) {
        Move-Item -LiteralPath $script:LogFile -Destination (Join-Path $logsDir ('install-{0}.log' -f (Get-Date -Format 'yyyyMMdd-HHmmss'))) -Force
    }
}
Write-Log '日志文件已就绪'
$script:DataDirPath = $dataDir

# 结束旧服务/进程，确保覆盖安装可以替换被占用的二进制。
if (-not $SkipService) {
    if (-not (Stop-FileUpdateServiceAndProcesses -TimeoutSeconds $StopTimeoutSeconds -Attempts 2)) {
        Write-Log '服务/进程无法停止：文件仍在被占用，安装中止（否则会出现 1.0.23 的 app.asar 旧版本问题）' 'ERROR'
        exit 4
    }
}

# 覆盖安装：如果旧版卸载器删除了 data，这里从升级备份恢复（只补缺失项）。
Restore-UpgradeBackup | Out-Null

if ($isUpgrade) {
    Write-Log '检测到已有安装/配置：按“升级”处理，保留 config.json 与历史数据'
}

# ============================================================================
# 1. 安装根 ACL：SYSTEM/Administrators 完全控制，Users 只读（保留其他已有 ACE）
# ============================================================================

$installRootIsDriveRoot = ($script:InstallRootPath -match '^[A-Za-z]:$')
if ($installRootIsDriveRoot) {
    Write-Log '安装根是盘符根目录，跳过安装根 ACL 收紧（避免影响整盘）' 'WARN'
} elseif (Test-ReparsePoint $script:InstallRootPath) {
    Write-Log '安装根是重解析点，跳过安装根 ACL 收紧' 'WARN'
} else {
    $rootGrant = @(
        (New-FileSystemGrant -Sid 'S-1-5-18'),
        (New-FileSystemGrant -Sid 'S-1-5-32-544'),
        (New-FileSystemGrant -Sid 'S-1-5-32-545' -Rights 'ReadAndExecute')
    )
    if (Set-HardenedAcl -Path $script:InstallRootPath -Grant $rootGrant -Label '安装根') {
        if (Test-NoBroadWrite $script:InstallRootPath) {
            Write-Log '安装根 ACL：SYSTEM/Administrators 完全控制，Users 只读'
        } else {
            Write-Log '安装根 ACL 收紧后仍存在普通用户可写 ACE' 'ERROR'
            exit 4
        }
    } else {
        Write-Log '安装根 ACL 收紧失败' 'ERROR'
        exit 4
    }
}

# ============================================================================
# 2. 数据目录 ACL：默认“SYSTEM + Administrators + 交互用户”，并保留已有其他 ACE
# ============================================================================

$interactiveSid = Get-InteractiveUserSid -ExplicitAccount $DataAclUser
if ($interactiveSid) {
    Write-Log ("交互用户 SID：{0}" -f $interactiveSid)
} else {
    Write-Log '未能识别交互用户（无人登录 / 由 SYSTEM 安装）；保留数据目录已有用户 ACE' 'WARN'
}

$groupSid = ''
$resolvedAclMode = $DataAcl
if ($DataAcl -eq 'auto') {
    if ($interactiveSid) { $resolvedAclMode = 'interactive-user' } else { $resolvedAclMode = 'admins-only' }
}
if (($resolvedAclMode -eq 'interactive-user') -and -not $interactiveSid) {
    Write-Log 'DataAcl=interactive-user 但找不到交互用户，降级为 admins-only（已有用户 ACE 仍保留）' 'WARN'
    $resolvedAclMode = 'admins-only'
}
if ($resolvedAclMode -eq 'group') {
    if (-not $DataAclGroup) {
        Write-Log 'DataAcl=group 但未提供 -DataAclGroup，降级为 admins-only' 'WARN'
        $resolvedAclMode = 'admins-only'
    } else {
        $groupSid = ConvertTo-SidString $DataAclGroup
        if (-not $groupSid) {
            Write-Log ("无法解析组 {0}，降级为 admins-only" -f $DataAclGroup) 'WARN'
            $resolvedAclMode = 'admins-only'
        }
    }
}

$dataGrant = @(
    (New-FileSystemGrant -Sid 'S-1-5-18'),
    (New-FileSystemGrant -Sid 'S-1-5-32-544')
)
switch ($resolvedAclMode) {
    'interactive-user' { if ($interactiveSid) { $dataGrant += (New-FileSystemGrant -Sid $interactiveSid -Rights 'Modify') } }
    'users-read' { $dataGrant += (New-FileSystemGrant -Sid 'S-1-5-32-545' -Rights 'ReadAndExecute') }
    'group' { if ($groupSid) { $dataGrant += (New-FileSystemGrant -Sid $groupSid -Rights 'Modify') } }
    default { }
}
Write-Log ("数据目录 ACL 模式：{0}" -f $resolvedAclMode)

$userDataAccess = ($resolvedAclMode -eq 'interactive-user' -or $resolvedAclMode -eq 'users-read' -or $resolvedAclMode -eq 'group')

if ($resolvedAclMode -eq 'admins-only' -or $resolvedAclMode -eq 'none') {
    Write-Log '注意：admins-only 模式下标准用户桌面端无法写 Electron userData（窗口状态/缓存），' 'WARN'
    Write-Log '      也可能无法在应用内下载更新；已有用户 ACE 会保留，不会因此失去历史数据访问权。' 'WARN'
}

if (Test-ReparsePoint $dataDir) {
    Write-Log '数据目录是重解析点，跳过 ACL 收紧（不跟随到其他位置）' 'WARN'
} else {
    if (-not (Set-HardenedAcl -Path $dataDir -Grant $dataGrant -Recurse -Label '数据目录')) {
        Write-Log '数据目录 ACL 加固失败' 'ERROR'
        exit 4
    }
    if (-not (Test-NoBroadWrite $dataDir)) {
        Write-Log '数据目录仍存在 BUILTIN\Users/Authenticated Users/Everyone 可写 ACE' 'ERROR'
        exit 4
    }
    $dataAclHealthy = $true
    foreach ($child in @(Get-TreeItemsNoReparse -Root $dataDir)) {
        if (-not (Test-ObjectAclHealthy -Path $child.FullName -RemovableSids @($script:BroadUserSids))) {
            Write-Log ("数据目录子项 ACL 异常（空 DACL 或缺少管理员权限）：{0}" -f $child.FullName) 'ERROR'
            $dataAclHealthy = $false
        }
    }
    if (-not $dataAclHealthy) {
        Write-Log '旧数据存在空 DACL/不可读文件，ACL 修复失败' 'ERROR'
        exit 4
    }
    if ($interactiveSid -and $resolvedAclMode -eq 'interactive-user') {
        if (-not (Test-AceForSid -Path $dataDir -Sid $interactiveSid -RequireWrite)) {
            # ACL 已通过“无普通用户可写”复核；这里仅作为桌面端功能告警，
            # 不阻断安装（不同 Windows 版本对继承 ACE 的 SID 解析存在差异）。
            Write-Log '交互用户数据目录写权限检查未命中，继续安装；如桌面端无法保存状态需管理员复核 ACL' 'WARN'
        }
    }
    Write-Log '数据目录 ACL 已加固（普通用户无新增写权限，已有用户 ACE 保留）'
}

# ============================================================================
# 3. 提权助手/日志/密钥目录（%ProgramData%\FileUpdate）
# ============================================================================

$programDataFileUpdate = Join-Path $script:ProgramDataRoot 'FileUpdate'
$stagingUpdates = Join-Path $programDataFileUpdate 'updates'
$stagingLogs = Join-Path $programDataFileUpdate 'logs'
$secretsDir = Join-Path $programDataFileUpdate 'secrets'
foreach ($dir in @($programDataFileUpdate, $stagingUpdates, $stagingLogs)) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
}
$stagingGrant = @(
    (New-FileSystemGrant -Sid 'S-1-5-18'),
    (New-FileSystemGrant -Sid 'S-1-5-32-544')
)
if ($interactiveSid) { $stagingGrant += (New-FileSystemGrant -Sid $interactiveSid -Rights 'Modify') }
foreach ($dir in @($stagingUpdates, $stagingLogs)) {
    if (-not (Test-ReparsePoint $dir)) {
        Set-HardenedAcl -Path $dir -Grant $stagingGrant -Label ('助手目录 ' + (Split-Path -Leaf $dir)) | Out-Null
        if (-not (Test-NoBroadWrite $dir)) {
            Write-Log ("提权助手目录仍对普通用户可写：{0}" -f $dir) 'ERROR'
            exit 4
        }
    }
}
# 未来把 webToken 移出 config.json 时使用；只有 SYSTEM/Administrators 可访问。
New-Item -ItemType Directory -Force -Path $secretsDir | Out-Null
if (-not (Test-ReparsePoint $secretsDir)) {
    Set-HardenedAcl -Path $secretsDir -Grant @(
        (New-FileSystemGrant -Sid 'S-1-5-18'),
        (New-FileSystemGrant -Sid 'S-1-5-32-544')
    ) -Label '密钥目录' | Out-Null
    if (-not (Test-NoBroadWrite $secretsDir)) {
        Write-Log ("密钥目录对普通用户可写：{0}" -f $secretsDir) 'ERROR'
        exit 4
    }
}
Write-Log ("提权助手目录：{0}" -f $stagingUpdates)

# ============================================================================
# 4. 旧版 ProgramData 数据：只迁移，不删除
# ============================================================================

if (-not $SkipLegacyMigration) {
    $legacyCandidates = New-Object System.Collections.Generic.List[string]
    $legacyCandidates.Add((Join-Path $script:ProgramDataRoot 'FileUpdateService'))
    if ($env:ProgramData -and ([IO.Path]::GetFullPath($env:ProgramData) -ne $script:ProgramDataRoot)) {
        $legacyCandidates.Add((Join-Path $env:ProgramData 'FileUpdateService'))
    }
    $legacyCandidates.Add('D:\ProgramData\FileUpdateService')

    foreach ($legacy in $legacyCandidates) {
        if (-not $legacy) { continue }
        if ([IO.Path]::GetFullPath($legacy).TrimEnd('\') -ieq $dataDir.TrimEnd('\')) { continue }
        if (-not (Test-Path -LiteralPath $legacy)) { continue }
        if (-not (Test-FileUpdateDataDirectory -Path $legacy)) {
            Write-Log ("跳过非 FileUpdate 数据的同名目录：{0}" -f $legacy) 'WARN'
            continue
        }
        if (Test-Path -LiteralPath $configPath) {
            Write-Log ("已存在当前配置，跳过旧数据迁移：{0}" -f $legacy)
            continue
        }
        Write-Log ("迁移旧版数据（只复制，不删除）：{0}" -f $legacy)
        foreach ($name in @('config.json', 'history.json')) {
            $source = Join-Path $legacy $name
            $target = Join-Path $dataDir $name
            if ((Test-Path -LiteralPath $source) -and -not (Test-Path -LiteralPath $target)) {
                Copy-Item -LiteralPath $source -Destination $target -Force
            }
        }
        foreach ($name in @('logs', 'resume', 'web-uploads')) {
            $source = Join-Path $legacy $name
            $target = Join-Path $dataDir $name
            if ((Test-Path -LiteralPath $source) -and -not (Test-Path -LiteralPath $target)) {
                Copy-Item -LiteralPath $source -Destination $target -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
        $migrationRecord = Join-Path $dataDir 'legacy-migration.json'
        try {
            @{ source = $legacy; migratedAt = (Get-Date).ToString('o'); policy = 'copy-only-no-delete' } |
                ConvertTo-Json | Set-Content -LiteralPath $migrationRecord -Encoding UTF8
        } catch { }
        Write-Log '旧数据已复制；原目录保留，确认无误后可手动删除。' 'WARN'
        break
    }
}

# ============================================================================
# 5. 配置：升级时原样保留，绝不因“读不到/没权限”而重置
# ============================================================================

$configRegenerated = $false
if (-not (Test-Path -LiteralPath $configPath)) {
    $publicDocuments = Join-Path $env:PUBLIC 'Documents\FileUpdate'
    $defaultConfig = [ordered]@{
        webEnabled       = $true
        webBind          = '127.0.0.1'
        webPort          = 980
        webAllowPathJobs = [bool]$AllowPathJobs
        autoStartWatch   = $true
        sourceDir        = (Join-Path $publicDocuments 'Source')
        outputDir        = (Join-Path $publicDocuments 'Output')
    }
    if ($AllowPathJobs) { $defaultConfig['webAllowPathJobsConfigured'] = $true }
    $defaultConfig | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding UTF8
    $configRegenerated = $true
    if ($isUpgrade) {
        Write-Log '升级过程中 config.json 丢失，已按默认值重建（sourceDir/outputDir 在 Public Documents 下，token 会重新生成）' 'ERROR'
        Write-Log '  请检查 %ProgramData%\FileUpdate\logs\install-*.log 与升级备份；这是数据保全失败的兜底路径。' 'ERROR'
    } else {
        Write-Log ("已生成默认配置：{0}" -f $configPath)
    }
    foreach ($dir in @($defaultConfig.sourceDir, $defaultConfig.outputDir)) {
        if ($dir -and -not (Test-Path -LiteralPath $dir)) {
            try { New-Item -ItemType Directory -Force -Path $dir | Out-Null } catch {
                Write-Log ("创建默认目录失败：{0}（{1}）" -f $dir, $_.Exception.Message) 'WARN'
            }
        }
    }
} else {
    $currentSnapshot = Get-ConfigSnapshot -ConfigPath $configPath
    if ($currentSnapshot -and $currentSnapshot.ParseError) {
        $brokenPath = $configPath + '.corrupt-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
        try {
            Move-Item -LiteralPath $configPath -Destination $brokenPath -Force -ErrorAction Stop
            Write-Log ("config.json 无法解析，已改名保留：{0}" -f $brokenPath) 'ERROR'
        } catch {
            Write-Log ("config.json 无法解析且改名失败：{0}" -f $_.Exception.Message) 'ERROR'
        }
        $publicDocuments = Join-Path $env:PUBLIC 'Documents\FileUpdate'
        [ordered]@{
            webEnabled       = $true
            webBind          = '127.0.0.1'
            webPort          = 980
            webAllowPathJobs = [bool]$AllowPathJobs
            autoStartWatch   = $true
            sourceDir        = (Join-Path $publicDocuments 'Source')
            outputDir        = (Join-Path $publicDocuments 'Output')
        } | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding UTF8
        $configRegenerated = $true
    } else {
        Write-Log '保留已有 config.json（升级不覆盖用户配置）'
        if ($AllowPathJobs) {
            try {
                $existing = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
                $existing | Add-Member -NotePropertyName webAllowPathJobs -NotePropertyValue $true -Force
                $existing | Add-Member -NotePropertyName webAllowPathJobsConfigured -NotePropertyValue $true -Force
                $existing | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding UTF8
                Write-Log '已按 -AllowPathJobs 显式开启 Web 路径任务' 'WARN'
            } catch {
                Write-Log ("按 -AllowPathJobs 更新配置失败：{0}" -f $_.Exception.Message) 'WARN'
            }
        } elseif ($currentSnapshot -and $currentSnapshot.Values -and $currentSnapshot.Values.Contains('webAllowPathJobs')) {
            if ($currentSnapshot.Values['webAllowPathJobs'] -eq $true) {
                Write-Log '检测到 webAllowPathJobs=true；引擎会在启动时按 1.0.22 安全基线迁移为 false。' 'WARN'
            }
        }
        if ($currentSnapshot -and $currentSnapshot.Values -and $currentSnapshot.Values.Contains('webToken') -and $currentSnapshot.Values['webToken']) {
            Write-Log 'config.json 中存在 webToken（本脚本不打印内容）；该文件对交互用户可读是已知残余风险。' 'WARN'
        }
    }
}

# 启动服务前的配置快照：用于发现“引擎以 SYSTEM 身份重写 config.json”。
$configBeforeStart = Get-ConfigSnapshot -ConfigPath $configPath
$configRawBeforeStart = ''
if (Test-Path -LiteralPath $configPath) {
    try { $configRawBeforeStart = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 } catch { }
}
$configSignatureBefore = Get-ConfigSignature -Snapshot $configBeforeStart

# ============================================================================
# 6. 证书策略（默认不导入）
# ============================================================================

$certificatePolicy = Test-CertificateImportRequested -Explicit $ImportCertificate
if (-not (Invoke-CertificatePolicy -Policy $certificatePolicy)) {
    Write-Log '证书策略执行失败' 'ERROR'
    exit 4
}

# ============================================================================
# 7. 版本一致性（在启动服务前检查，避免运行混合版本）
# ============================================================================

$versionCheck = Test-InstallVersionConsistency -Root $script:InstallRootPath -Expected $ExpectedVersion
Write-Log ("版本一致性：主程序={0} app.asar={1} 期望={2}" -f `
        $(if ($versionCheck.ExeVersion) { $versionCheck.ExeVersion } else { '未知' }),
        $(if ($versionCheck.AsarVersion) { $versionCheck.AsarVersion } else { '未知' }),
        $(if ($versionCheck.Expected) { $versionCheck.Expected } else { '未指定' }))
foreach ($message in $versionCheck.Messages) { Write-Log $message 'WARN' }
if (-not $versionCheck.Ok) {
    Write-Log '版本一致性校验失败：升级/安装没有替换掉旧文件（通常是服务或桌面进程占用）' 'ERROR'
    exit 6
}

# ============================================================================
# 8. 机器级元数据（供提权助手/运维脚本定位目录）
# ============================================================================

if (-not $SkipRegistration) {
    try {
        $key = 'HKLM:\SOFTWARE\FileUpdate'
        New-Item -Path $key -Force | Out-Null
        Set-ItemProperty -LiteralPath $key -Name 'InstallRoot' -Value $script:InstallRootPath
        Set-ItemProperty -LiteralPath $key -Name 'DataDir' -Value $dataDir
        Set-ItemProperty -LiteralPath $key -Name 'UpdateStagingDir' -Value $stagingUpdates
        Set-ItemProperty -LiteralPath $key -Name 'SecretsDir' -Value $secretsDir
        Set-ItemProperty -LiteralPath $key -Name 'DataAclMode' -Value $resolvedAclMode
        Set-ItemProperty -LiteralPath $key -Name 'Version' -Value $(if ($versionCheck.ExeVersion) { $versionCheck.ExeVersion } else { '' })
        $installerKey = Join-Path $key 'Installer'
        New-Item -Path $installerKey -Force | Out-Null
        Set-ItemProperty -LiteralPath $installerKey -Name 'LastInstallAt' -Value (Get-Date).ToString('o')
        Write-Log '已写入 HKLM\SOFTWARE\FileUpdate 安装元数据'
    } catch {
        Write-Log ("写入 HKLM 元数据失败：{0}" -f $_.Exception.Message) 'WARN'
    }
}

# ============================================================================
# 9. 服务注册（除非 -SkipService）
# ============================================================================

if ($SkipService) {
    Write-Log '已跳过服务注册/启动（-SkipService）'
} else {
    if (-not (Install-FileUpdateService -BinaryPath $serviceBinary)) {
        Write-Log 'FileUpdateService 安装失败' 'ERROR'
        exit 3
    }
}

# ============================================================================
# 10. 启动后配置保全 + 运行版本自检
# ============================================================================

if (-not $SkipService) {
    $configAfterStart = Get-ConfigSnapshot -ConfigPath $configPath
    $configSignatureAfter = Get-ConfigSignature -Snapshot $configAfterStart
    if ($configSignatureBefore -and $configSignatureBefore -ne $configSignatureAfter) {
        $changed = @(Get-ConfigChangedKeys -Before $configBeforeStart -After $configAfterStart)
        Write-Log ("服务启动后 config.json 关键字段被改写：{0}" -f ($changed -join ',')) 'ERROR'
        if ($configRawBeforeStart) {
            try {
                Set-Content -LiteralPath $configPath -Value $configRawBeforeStart -Encoding UTF8 -NoNewline
                Write-Log '已还原安装前的 config.json，并重启服务' 'WARN'
                Restart-FileUpdateService | Out-Null
                Start-Sleep -Seconds 2
                $configFinal = Get-ConfigSnapshot -ConfigPath $configPath
                if ((Get-ConfigSignature -Snapshot $configFinal) -ne $configSignatureBefore) {
                    $changedFinal = @(Get-ConfigChangedKeys -Before $configBeforeStart -After $configFinal)
                    Write-Log ("还原后 config.json 仍被改写：{0}" -f ($changedFinal -join ',')) 'ERROR'
                    Write-Log '  说明引擎/服务仍在按 SYSTEM 配置目录重建配置，升级数据保全失败。' 'ERROR'
                    exit 6
                }
                Write-Log 'config.json 已保持升级前的 token/sourceDir/outputDir'
            } catch {
                Write-Log ("还原 config.json 失败：{0}" -f $_.Exception.Message) 'ERROR'
                exit 6
            }
        } else {
            exit 6
        }
    } else {
        Write-Log 'config.json 关键字段在服务启动后保持不变'
    }

    # 运行时版本自检（/api/health 公开）：失败只告警，不影响安装结果（可能未启用 Web）。
    if ($configAfterStart -and $configAfterStart.Values -and $configAfterStart.Values.Contains('webEnabled') -and
        $configAfterStart.Values['webEnabled'] -eq $true -and
        $configAfterStart.Values.Contains('webPort')) {
        $port = [int]$configAfterStart.Values['webPort']
        $runningVersion = Normalize-VersionText (Get-RunningWebVersion -Port $port)
        if ($runningVersion) {
            Write-Log ("运行版本（/api/health）：{0}" -f $runningVersion)
            if ($versionCheck.Expected -and $runningVersion -ne $versionCheck.Expected) {
                Write-Log ("运行版本 {0} 与安装版本 {1} 不一致；如持续出现请重启服务/机器" -f $runningVersion, $versionCheck.Expected) 'WARN'
            }
        } else {
            Write-Log ("无法从 /api/health 读取运行版本（端口 {0}；Web 未就绪或已关闭）" -f $port) 'WARN'
        }
    }
}

# ============================================================================
# 11. 结果汇总
# ============================================================================

Write-Log '========== 结果 =========='
Write-Log ("安装根 ACL：SYSTEM/Administrators 完全控制，Users 只读；数据目录模式：{0}" -f $resolvedAclMode)
Write-Log ("数据目录：{0}" -f $dataDir)
Write-Log ("提权助手目录：{0}（SYSTEM/Administrators{1}）" -f $stagingUpdates, $(if ($interactiveSid) { '/交互用户' } else { '' }))
Write-Log ("证书导入：{0}（{1}）" -f $(if ($certificatePolicy.Enabled) { '已请求' } else { '未请求' }), $certificatePolicy.Source)
Write-Log ("配置：{0}" -f $(if ($configRegenerated) { '按默认值重建' } else { '保留原有配置' }))
Write-Log ("版本：主程序 {0} / app.asar {1}" -f $versionCheck.ExeVersion, $versionCheck.AsarVersion)
if (-not $userDataAccess) {
    Write-Log '提示：当前模式不允许标准用户写数据目录，桌面端功能会受限。' 'WARN'
}
Write-Log '========== FileUpdate 安装/ACL 加固完成 =========='
exit 0
