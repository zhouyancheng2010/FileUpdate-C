#Requires -Version 5.1
<#
.SYNOPSIS
    FileUpdate 卸载/升级准备脚本（1.0.23 数据保留 + 静默卸载真实退出码策略）。

.DESCRIPTION
    由 NSIS（build/installer.nsh）或 MSI（scripts/patch-msi-template.js）以管理员/
    SYSTEM 身份调用，也可以手动执行。

    与 1.0.22 的差异：
      1. -Upgrade 模式（覆盖安装准备）只停止服务与进程，并且默认返回真实结果：
         服务/进程未退出时返回 3，而不是静默返回 0。MSI/NSIS 现在用
         `-Upgrade -RequireStopped` 调用它，失败就中止升级 —— 1.0.23 P1 的
         “升级后 resources\app.asar 仍是旧版本”就是文件被服务占用造成的。
      2. 停止服务分两轮：Stop-Service + 等待 STOPPED（默认 45s）→ 结束进程 →
         再确认；仍不干净再重试一轮。只结束安装根下的 javaw.exe，不误杀其他 Java。
      3. 真实卸载会清理：服务、数据（默认保留）、证书、ProgramData 助手目录、
         旧版数据、HKLM 元数据、右键菜单（HKLM/HKCU/所有已加载用户配置单元）、
         公共桌面/开始菜单快捷方式，并校验 Web 端口是否还有本产品进程在监听。
      4. 退出码：0 成功；3 服务/进程/端口仍有残留；4 拒绝执行不安全的删除；
         5 安装根无效；2 参数/环境错误。

.PARAMETER PurgeData
    显式删除 <安装根>\data 与（确认属于本项目的）旧版 ProgramData 数据目录。
    未指定时默认保留（与 deleteAppDataOnUninstall: false 一致）。

.PARAMETER KeepCertificate
    保留自签名证书（不删除机器/用户信任存储）。

.PARAMETER Upgrade
    覆盖安装模式：只停止服务/进程，不删数据/证书/注册表/菜单/快捷方式。

.PARAMETER RequireStopped
    配合 -Upgrade：停止不干净时返回 3（MSI 停止服务动作 / NSIS customInit 使用）。

.PARAMETER StopTimeoutSeconds
    单次等待服务进入 STOPPED 的超时（默认 45 秒）。

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File uninstall-service.ps1

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File uninstall-service.ps1 -Upgrade -RequireStopped

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File uninstall-service.ps1 -PurgeData
#>
[CmdletBinding()]
param(
    [string]$InstallRoot = '',
    [string]$ProgramDataRoot = '',
    [switch]$PurgeData,
    [switch]$KeepCertificate,
    [switch]$Upgrade,
    [switch]$SkipService,
    [switch]$SkipStagingCleanup,
    [switch]$SkipRegistration,
    [switch]$RequireStopped,
    [ValidateRange(5, 600)][int]$StopTimeoutSeconds = 45
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$script:ServiceName = 'FileUpdateService'
$script:SignerThumbprint = '61901A0CA21455F60A7A188EEC1E9AB0757788D5'
$script:LogFile = $null
# 只结束这些进程名，以及安装根下 resources\engine\service\javaw.exe。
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

function Test-ReparsePoint {
    param([Parameter(Mandatory = $true)][string]$Path)
    try {
        $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
        return (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)
    } catch { return $false }
}

function Test-FileUpdateDataDirectory {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    $configPath = Join-Path $Path 'config.json'
    if (-not (Test-Path -LiteralPath $configPath)) { return $false }
    try { $config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $false }
    if (-not $config) { return $false }
    $names = @($config.PSObject.Properties | ForEach-Object { $_.Name })
    foreach ($key in @('webPort', 'webBind', 'sourceDir', 'outputDir', 'webEnabled', 'webToken', 'autoStartWatch')) {
        if ($names -contains $key) { return $true }
    }
    return $false
}

# ---------------------------------------------------------------------------
# 进程/服务
# ---------------------------------------------------------------------------

function Get-FileUpdateProcesses {
    <# 返回本产品进程：FileUpdate/FileUpdateCore/FileUpdateService +
       安装根下 resources\engine\service\javaw.exe（不误杀其他 Java 程序）。 #>
    $list = New-Object System.Collections.Generic.List[object]
    foreach ($name in $script:OwnProcessNames) {
        try {
            foreach ($item in @(Get-Process -Name $name -ErrorAction SilentlyContinue)) {
                if (-not $item) { continue }
                # 僵尸进程（已退出但句柄未释放）会被 Get-Process 列出，必须过滤，
                # 否则卸载会误判“进程未退出”而跳过删除服务。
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
    <# 停止服务 + 结束进程，最多 $Attempts 轮；返回 $true 表示服务已停止且无进程。 #>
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
        Write-Log '服务/进程无法停止，跳过服务删除' 'ERROR'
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

# ---------------------------------------------------------------------------
# 数据/证书/注册表/菜单/快捷方式
# ---------------------------------------------------------------------------

function Test-SafeDataPurgeTarget {
    param(
        [Parameter(Mandatory = $true)][string]$DataDir,
        [Parameter(Mandatory = $true)][string]$Root
    )
    $full = [IO.Path]::GetFullPath($DataDir).TrimEnd('\', '/')
    if ($full.Length -le 3) { return @{ Ok = $false; Reason = '路径过短' } }
    if ($full -match '^[A-Za-z]:$') { return @{ Ok = $false; Reason = '盘符根目录' } }
    if ((Split-Path -Leaf $full) -ne 'data') { return @{ Ok = $false; Reason = '不是安装根下的 data 目录' } }
    $expectedParent = [IO.Path]::GetFullPath($Root).TrimEnd('\', '/')
    if ((Split-Path -Parent $full).TrimEnd('\', '/') -ine $expectedParent) {
        return @{ Ok = $false; Reason = '不在安装根目录下' }
    }
    if (Test-ReparsePoint $full) { return @{ Ok = $false; Reason = '数据目录是重解析点' } }
    if (Test-Path -LiteralPath $full) {
        $items = @(Get-ChildItem -LiteralPath $full -Force -ErrorAction SilentlyContinue)
        if ($items.Count -gt 0) {
            $looksOurs = $false
            foreach ($name in @('config.json', 'history.json', 'logs', 'resume', 'web-uploads', 'updates', 'data-location.txt')) {
                if (Test-Path -LiteralPath (Join-Path $full $name)) { $looksOurs = $true; break }
            }
            if (-not $looksOurs) { return @{ Ok = $false; Reason = '目录内容不像 FileUpdate 数据' } }
        }
    }
    return @{ Ok = $true; Reason = '' }
}

function Remove-FileUpdateCertificate {
    param([string]$Thumbprint)
    if (-not $Thumbprint) { return }
    $removed = 0
    & certutil.exe -delstore Root $Thumbprint | Out-Null
    if ($LASTEXITCODE -eq 0) { $removed++ }
    & certutil.exe -delstore TrustedPublisher $Thumbprint | Out-Null
    if ($LASTEXITCODE -eq 0) { $removed++ }
    & certutil.exe -user -delstore Root $Thumbprint | Out-Null
    if ($LASTEXITCODE -eq 0) { $removed++ }
    & certutil.exe -user -delstore TrustedPublisher $Thumbprint | Out-Null
    if ($LASTEXITCODE -eq 0) { $removed++ }
    # 其他已加载用户配置单元（HKU）里的同名指纹：卸载器通常以管理员运行，
    # 只有注销后用户 hive 才会卸载，因此这里直接按 SID 清理。
    $storeNames = @('Root', 'TrustedPublisher')
    $userHives = @(Get-ChildItem -Path 'Registry::HKEY_USERS' -ErrorAction SilentlyContinue |
        Where-Object { (Split-Path -Leaf $_.Name) -match '^S-1-5-21-' })
    foreach ($hive in $userHives) {
        foreach ($store in $storeNames) {
            $keyPath = 'Registry::{0}\SOFTWARE\Microsoft\SystemCertificates\{1}\Certificates\{2}' -f $hive.Name, $store, $Thumbprint
            try {
                if (Test-Path -LiteralPath $keyPath) {
                    Remove-Item -LiteralPath $keyPath -Recurse -Force -ErrorAction Stop
                    $removed++
                }
            } catch {
                Write-Log ("清理用户证书失败：{0}（{1}）" -f $keyPath, $_.Exception.Message) 'WARN'
            }
        }
    }
    Write-Log ("证书清理：已处理 {0} 个存储项（指纹 {1}）" -f $removed, $Thumbprint)
}

function Remove-FileUpdateContextMenu {
    <# 右键菜单：HKLM（1.0.23 per-machine）+ 所有已加载用户配置单元 + 当前用户。
       1.0.22 及以前写的是 HKCU，卸载时常常漏掉其他用户的残留。 #>
    $subKeys = @(
        'Software\Classes\Directory\shell\FileUpdate',
        'Software\Classes\*\shell\FileUpdate'
    )
    $roots = New-Object System.Collections.Generic.List[string]
    $roots.Add('HKLM:\')
    $roots.Add('HKCU:\')
    foreach ($hive in @(Get-ChildItem -Path 'Registry::HKEY_USERS' -ErrorAction SilentlyContinue)) {
        if ((Split-Path -Leaf $hive.Name) -match '^S-1-5-21-') {
            $roots.Add(('Registry::{0}' -f $hive.Name))
        }
    }
    $removed = 0
    foreach ($root in ($roots | Select-Object -Unique)) {
        foreach ($sub in $subKeys) {
            $keyPath = Join-Path $root $sub
            try {
                if (Test-Path -LiteralPath $keyPath) {
                    Remove-Item -LiteralPath $keyPath -Recurse -Force -ErrorAction Stop
                    $removed++
                }
            } catch {
                Write-Log ("清理右键菜单失败：{0}（{1}）" -f $keyPath, $_.Exception.Message) 'WARN'
            }
        }
    }
    Write-Log ("右键菜单清理：已处理 {0} 个注册表项" -f $removed)
}

function Remove-FileUpdateShortcuts {
    $candidates = New-Object System.Collections.Generic.List[string]
    if ($env:PUBLIC) {
        $candidates.Add((Join-Path $env:PUBLIC 'Desktop\FileUpdate.lnk'))
    }
    if ($env:ProgramData) {
        $candidates.Add((Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\FileUpdate.lnk'))
        $candidates.Add((Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\FileUpdate\FileUpdate.lnk'))
    }
    $removed = 0
    foreach ($shortcut in ($candidates | Select-Object -Unique)) {
        if (-not (Test-Path -LiteralPath $shortcut)) { continue }
        try {
            Remove-Item -LiteralPath $shortcut -Force -ErrorAction Stop
            $removed++
        } catch {
            Write-Log ("删除快捷方式失败：{0}（{1}）" -f $shortcut, $_.Exception.Message) 'WARN'
        }
    }
    if ($env:ProgramData) {
        $menuDir = Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\FileUpdate'
        if (Test-Path -LiteralPath $menuDir) {
            $left = @(Get-ChildItem -LiteralPath $menuDir -Force -ErrorAction SilentlyContinue)
            if ($left.Count -eq 0) {
                try { Remove-Item -LiteralPath $menuDir -Force -ErrorAction Stop } catch { }
            }
        }
    }
    Write-Log ("快捷方式清理：已删除 {0} 个" -f $removed)
}

function Get-FileUpdateWebPort {
    param([string]$ConfigPath)
    $port = 980
    if ($ConfigPath -and (Test-Path -LiteralPath $ConfigPath)) {
        try {
            $config = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($config -and ($config.PSObject.Properties.Name -contains 'webPort')) {
                $value = [int]$config.webPort
                if ($value -gt 0 -and $value -le 65535) { $port = $value }
            }
        } catch { }
    }
    return $port
}

function Get-TcpListenerProcessIds {
    param([int]$Port)
    $ids = New-Object System.Collections.Generic.List[int]
    # netstat 优先：Get-NetTCPConnection 依赖 CIM/WMI，个别机器上会卡住数分钟
    # （实测升级时卸载卡死），netstat 快且稳定。
    $usedNetstat = $false
    try {
        $lines = @(& netstat.exe -ano -p tcp 2>$null)
        if ($lines.Count -gt 0) {
            $usedNetstat = $true
            foreach ($line in $lines) {
                if ($line -match ('^\s*TCP\s+\S+:' + $Port + '\s+\S+\s+LISTENING\s+(\d+)')) {
                    $ids.Add([int]$Matches[1])
                }
            }
        }
    } catch { }
    if (-not $usedNetstat) {
        try {
            foreach ($conn in @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
                if ($conn -and $conn.OwningProcess) { $ids.Add([int]$conn.OwningProcess) }
            }
        } catch { }
    }
    return $ids
}

function Test-FileUpdatePortReleased {
    <# 卸载后的断言：端口上如果还是本产品进程在监听，说明服务/进程没清干净。 #>
    param([int]$Port)
    $ids = @(Get-TcpListenerProcessIds -Port $Port)
    if ($ids.Count -eq 0) { return $true }
    $ours = @()
    foreach ($processId in ($ids | Select-Object -Unique)) {
        $proc = Get-Process -Id $processId -ErrorAction SilentlyContinue
        if (-not $proc) { continue }
        $path = ''
        try { $path = [string]$proc.Path } catch { }
        if ($script:OwnProcessNames -contains $proc.ProcessName) { $ours += $proc }
        elseif ($path -and ($path -like '*\resources\engine\service\javaw.exe')) { $ours += $proc }
    }
    if ($ours.Count -gt 0) {
        Write-Log ("端口 {0} 仍被本产品进程监听（{1}），卸载不完整" -f $Port, (($ours | ForEach-Object { $_.ProcessName }) -join ',')) 'ERROR'
        return $false
    }
    Write-Log ("端口 {0} 被其他程序占用（不属于 FileUpdate），不计为残留" -f $Port)
    return $true
}

# ============================================================================
# 0. 路径
# ============================================================================

$scriptDir = [IO.Path]::GetFullPath($PSScriptRoot)
if (-not $InstallRoot) {
    $InstallRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $scriptDir))
}
$installRootPath = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\', '/')
if (-not $installRootPath -or $installRootPath.Length -le 3) {
    Write-Error "安装根无效：$InstallRoot"
    exit 5
}
if (-not $ProgramDataRoot) { $ProgramDataRoot = $env:ProgramData }
$ProgramDataRoot = [IO.Path]::GetFullPath($ProgramDataRoot).TrimEnd('\', '/')

$dataDir = Join-Path $installRootPath 'data'
$configPath = Join-Path $dataDir 'config.json'
$programDataFileUpdate = Join-Path $ProgramDataRoot 'FileUpdate'

Write-Host ''
Write-Log '========== FileUpdate 卸载开始 =========='
Write-Log ("安装根：{0}" -f $installRootPath)
Write-Log ("数据目录：{0}" -f $dataDir)
Write-Log ("模式：{0}{1}" -f $(if ($Upgrade) { '覆盖安装（只停服务）' } else { '卸载' }), $(if ($PurgeData) { ' + 删除数据' } else { ' + 保留数据' }))

# 日志放在 ProgramData\FileUpdate\logs，删除数据目录不会丢失卸载记录。
$uninstallLogs = Join-Path $programDataFileUpdate 'logs'
try {
    New-Item -ItemType Directory -Force -Path $uninstallLogs | Out-Null
    $script:LogFile = Join-Path $uninstallLogs ('uninstall-{0}.log' -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
} catch { }

# ============================================================================
# 1. 覆盖安装模式：只停止服务/进程（并返回真实结果）
# ============================================================================

if ($Upgrade) {
    $stopped = $true
    if (-not $SkipService) {
        $stopped = Stop-FileUpdateServiceAndProcesses -TimeoutSeconds $StopTimeoutSeconds -Attempts 2
    }
    if (-not $stopped) {
        Write-Log '覆盖安装准备失败：服务或 FileUpdate 进程仍未退出' 'ERROR'
        Write-Log '  resources\app.asar 等文件会被占用，继续升级会残留旧版本前端。' 'ERROR'
        if ($RequireStopped) {
            Write-Log '  按 -RequireStopped 返回退出码 3，调用方必须中止升级。' 'ERROR'
            exit 3
        }
        Write-Log '  未指定 -RequireStopped：继续，但升级可能不完整。' 'WARN'
    } else {
        Write-Log '覆盖安装：服务与进程已全部退出，保留数据、证书与注册表'
    }
    Write-Log '========== FileUpdate 升级准备完成 =========='
    exit 0
}

# ============================================================================
# 2. 停止并删除服务
# ============================================================================

$serviceOk = $true
if ($SkipService) {
    Write-Log '已跳过服务停止/删除（-SkipService）'
} else {
    if (-not (Remove-FileUpdateService)) {
        Write-Log '服务仍存在或进程未退出，卸载不完整' 'ERROR'
        $serviceOk = $false
    } else {
        Write-Log 'FileUpdateService 已删除'
    }
}

# ============================================================================
# 3. 数据目录：默认保留，显式 -PurgeData 才删除
# ============================================================================

if (-not $PurgeData) {
    Write-Log ("保留数据目录（与 deleteAppDataOnUninstall=false 一致）：{0}" -f $dataDir)
    Write-Log '  需要彻底清理时：uninstall-service.ps1 -PurgeData'
} else {
    $safety = Test-SafeDataPurgeTarget -DataDir $dataDir -Root $installRootPath
    if (-not $safety.Ok) {
        Write-Log ("拒绝删除数据目录：{0}（{1}）" -f $dataDir, $safety.Reason) 'ERROR'
        exit 4
    }
    if (Test-Path -LiteralPath $dataDir) {
        try {
            Remove-Item -LiteralPath $dataDir -Recurse -Force -ErrorAction Stop
            Write-Log ("已删除数据目录（显式 -PurgeData）：{0}" -f $dataDir)
        } catch {
            Write-Log ("删除数据目录失败：{0}" -f $_.Exception.Message) 'ERROR'
            exit 4
        }
    } else {
        Write-Log '数据目录不存在，无需删除'
    }
}

# 升级备份目录（NSIS 覆盖安装时创建在安装根同级）：卸载后不再需要。
$upgradeBackup = Join-Path (Split-Path -Parent $installRootPath) 'FileUpdate-upgrade-backup'
if ((Test-Path -LiteralPath $upgradeBackup) -and -not (Test-ReparsePoint $upgradeBackup)) {
    try {
        Remove-Item -LiteralPath $upgradeBackup -Recurse -Force -ErrorAction Stop
        Write-Log ("已清理升级备份目录：{0}" -f $upgradeBackup)
    } catch {
        Write-Log ("清理升级备份目录失败：{0}" -f $_.Exception.Message) 'WARN'
    }
}

# ============================================================================
# 4. 证书：默认清理本项目固定指纹
# ============================================================================

if ($KeepCertificate) {
    Write-Log '已按 -KeepCertificate 保留自签名证书'
} else {
    try { Remove-FileUpdateCertificate -Thumbprint $script:SignerThumbprint } catch {
        Write-Log ("证书清理异常：{0}" -f $_.Exception.Message) 'WARN'
    }
}

# ============================================================================
# 5. 提权助手/密钥目录清理（保留卸载日志）
# ============================================================================

if (-not $SkipStagingCleanup) {
    foreach ($sub in @('updates', 'secrets')) {
        $target = Join-Path $programDataFileUpdate $sub
        if (-not (Test-Path -LiteralPath $target)) { continue }
        if (Test-ReparsePoint $target) {
            Write-Log ("跳过重解析点：{0}" -f $target) 'WARN'
            continue
        }
        try {
            Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction Stop
            Write-Log ("已清理助手/密钥目录：{0}" -f $target)
        } catch {
            Write-Log ("清理失败：{0}（{1}）" -f $target, $_.Exception.Message) 'WARN'
        }
    }
    # 仅有 logs 时保留目录；若为空则移除。
    try {
        $left = @(Get-ChildItem -LiteralPath $programDataFileUpdate -Force -ErrorAction SilentlyContinue)
        if ($left.Count -eq 0) { Remove-Item -LiteralPath $programDataFileUpdate -Force -ErrorAction SilentlyContinue }
    } catch { }
}

# ============================================================================
# 6. 旧版 ProgramData 数据：仅在 -PurgeData 且确认属于本项目时删除
# ============================================================================

$legacyCandidate = Join-Path $ProgramDataRoot 'FileUpdateService'
if ($PurgeData) {
    if (Test-Path -LiteralPath $legacyCandidate) {
        if ((Test-FileUpdateDataDirectory -Path $legacyCandidate) -and -not (Test-ReparsePoint $legacyCandidate)) {
            try {
                Remove-Item -LiteralPath $legacyCandidate -Recurse -Force -ErrorAction Stop
                Write-Log ("已删除旧版数据目录（-PurgeData）：{0}" -f $legacyCandidate)
            } catch {
                Write-Log ("删除旧版数据目录失败：{0}" -f $_.Exception.Message) 'WARN'
            }
        } else {
            Write-Log ("跳过非 FileUpdate 数据或重解析点：{0}" -f $legacyCandidate) 'WARN'
        }
    }
} elseif (Test-Path -LiteralPath $legacyCandidate) {
    Write-Log ("保留旧版数据目录：{0}（-PurgeData 可显式删除）" -f $legacyCandidate)
}
if (Test-Path -LiteralPath 'D:\ProgramData\FileUpdateService') {
    Write-Log '检测到 D:\ProgramData\FileUpdateService；出于安全考虑卸载器不会自动删除，请确认归属后手动处理。' 'WARN'
}

# ============================================================================
# 7. 注册表元数据 / 右键菜单 / 快捷方式
# ============================================================================

if (-not $SkipRegistration) {
    try {
        if (Test-Path -LiteralPath 'HKLM:\SOFTWARE\FileUpdate') {
            Remove-Item -LiteralPath 'HKLM:\SOFTWARE\FileUpdate' -Recurse -Force -ErrorAction Stop
            Write-Log '已移除 HKLM\SOFTWARE\FileUpdate 安装元数据'
        }
    } catch {
        Write-Log ("移除 HKLM 元数据失败：{0}" -f $_.Exception.Message) 'WARN'
    }
}
try { Remove-FileUpdateContextMenu } catch {
    Write-Log ("右键菜单清理异常：{0}" -f $_.Exception.Message) 'WARN'
}
try { Remove-FileUpdateShortcuts } catch {
    Write-Log ("快捷方式清理异常：{0}" -f $_.Exception.Message) 'WARN'
}

# ============================================================================
# 8. 结果 + 残留断言
# ============================================================================

$serviceLeft = Get-Service -Name $script:ServiceName -ErrorAction SilentlyContinue
$leftProcesses = @(Get-FileUpdateProcesses)
$webPort = Get-FileUpdateWebPort -ConfigPath $configPath
$portReleased = $true
if (-not $SkipService) {
    $portReleased = Test-FileUpdatePortReleased -Port $webPort
}

Write-Log '========== 结果 =========='
Write-Log ("服务：{0}" -f $(if ($serviceLeft) { $serviceLeft.Status } else { '已删除' }))
Write-Log ("进程残留：{0}" -f $leftProcesses.Count)
Write-Log ("数据目录：{0}" -f $(if (Test-Path -LiteralPath $dataDir) { '已保留' } else { '已删除' }))
Write-Log ("Web 端口 {0}：{1}" -f $webPort, $(if ($portReleased) { '已释放或非本产品占用' } else { '仍被本产品监听' }))
Write-Log '========== FileUpdate 卸载完成 =========='

if (-not $serviceOk) {
    Write-Log '服务/进程残留：请重启后重试，或手动 sc.exe delete FileUpdateService' 'ERROR'
    exit 3
}
if (-not $SkipService -and ($serviceLeft -or $leftProcesses.Count -gt 0 -or -not $portReleased)) {
    Write-Log '卸载后仍有服务/进程/端口残留' 'ERROR'
    exit 3
}
exit 0
