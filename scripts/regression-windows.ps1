# FileUpdate regression harness - Windows native operations helper.
#
# This script is intentionally ASCII-only so that Windows PowerShell 5.1 can
# parse it regardless of the active code page (the repository path contains
# non-ASCII characters). All product-specific strings are passed in through a
# JSON payload file and all results are written to a JSON result file as UTF-8
# without BOM.
#
# Usage (called by scripts/run-regression.js):
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass `
#     -File scripts/regression-windows.ps1 -Action <action> `
#     -PayloadPath <in.json> -ResultPath <out.json>
#
# Result shape: { ok: true, data: <object> } or { ok: false, error: "..." }.
# The process always exits 0 so callers can read the error payload.

param(
    [Parameter(Mandatory = $true)][string]$Action,
    [Parameter(Mandatory = $true)][string]$PayloadPath,
    [Parameter(Mandatory = $true)][string]$ResultPath
)

$ErrorActionPreference = 'Stop'
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:DefaultProductNames = @('FileUpdate')
$script:DefaultServiceName = 'FileUpdateService'

function Write-Result {
    param($Value)
    $json = $Value | ConvertTo-Json -Depth 16
    [System.IO.File]::WriteAllText($ResultPath, $json, $script:Utf8NoBom)
}

function Get-Payload {
    param([string]$Name, $Default = $null)
    if ($null -eq $payload) { return $Default }
    $prop = $payload.PSObject.Properties[$Name]
    if ($null -eq $prop -or $null -eq $prop.Value) { return $Default }
    return $prop.Value
}

function Get-PayloadArray {
    param([string]$Name, [string[]]$Default = @())
    $value = Get-Payload -Name $Name -Default $null
    if ($null -eq $value) { return $Default }
    return @($value)
}

function Get-FullPathSafe {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return '' }
    try { return [System.IO.Path]::GetFullPath($Path) } catch { return $Path }
}

function Test-PathUnder {
    param([string]$Path, [string]$Root)
    if ([string]::IsNullOrWhiteSpace($Path) -or [string]::IsNullOrWhiteSpace($Root)) { return $false }
    $full = Get-FullPathSafe $Path
    $rootFull = (Get-FullPathSafe $Root).TrimEnd('\') + '\'
    return $full.StartsWith($rootFull, [System.StringComparison]::OrdinalIgnoreCase)
}

function Get-RegDefault {
    param([string]$Path)
    try {
        $item = Get-ItemProperty -LiteralPath $Path -ErrorAction Stop
        return [string]$item.'(default)'
    } catch {
        return $null
    }
}

function Get-RegValue {
    param([string]$Path, [string]$Name)
    try {
        $item = Get-ItemProperty -LiteralPath $Path -ErrorAction Stop
        return [string]$item.$Name
    } catch {
        return $null
    }
}

function Get-ExeFromCommandLine {
    param([string]$CommandLine)
    if ([string]::IsNullOrWhiteSpace($CommandLine)) { return '' }
    $trimmed = $CommandLine.Trim()
    if ($trimmed -match '^\s*"([^"]+)"') { return $Matches[1] }
    if ($trimmed -match '^\s*(\S+)') { return $Matches[1] }
    return ''
}

function Get-ProductProcesses {
    param([string[]]$Names)
    $result = @()
    foreach ($name in $Names) {
        foreach ($proc in (Get-Process -Name $name -ErrorAction SilentlyContinue)) {
            $path = $null
            try { $path = $proc.Path } catch { $path = $null }
            $started = $null
            try { $started = $proc.StartTime.ToString('o') } catch { $started = $null }
            $result += [pscustomobject]@{
                pid       = $proc.Id
                name      = $proc.ProcessName
                path      = $path
                startTime = $started
            }
        }
    }
    return $result
}

function Get-UninstallEntries {
    param([string[]]$Names)
    $entries = New-Object System.Collections.ArrayList
    $roots = @(
        @{ Hive = 'HKLM'; Path = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall' },
        @{ Hive = 'HKLM'; Path = 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall' },
        @{ Hive = 'HKCU'; Path = 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall' }
    )
    foreach ($root in $roots) {
        if (-not (Test-Path -LiteralPath $root.Path)) { continue }
        $children = @(Get-ChildItem -LiteralPath $root.Path -ErrorAction SilentlyContinue)
        foreach ($key in $children) {
            $props = $null
            try { $props = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction Stop } catch { continue }
            if ($null -eq $props -or $null -eq $props.DisplayName) { continue }
            $display = [string]$props.DisplayName
            $matched = $false
            foreach ($name in $Names) {
                if ($name -ieq $display) { $matched = $true; break }
            }
            if (-not $matched) { continue }
            $uninstallString = ''
            if ($null -ne $props.UninstallString) { $uninstallString = [string]$props.UninstallString }
            $quietString = ''
            if ($null -ne $props.QuietUninstallString) { $quietString = [string]$props.QuietUninstallString }
            $productCode = $null
            if ($key.PSChildName -match '^\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}$') {
                $productCode = $key.PSChildName
            } elseif ($uninstallString -match '\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}') {
                $productCode = $Matches[0]
            }
            $installLocation = ''
            if ($null -ne $props.InstallLocation) { $installLocation = [string]$props.InstallLocation }
            $entries.Add([pscustomobject]@{
                displayName     = $display
                displayVersion  = if ($null -ne $props.DisplayVersion) { [string]$props.DisplayVersion } else { '' }
                publisher       = if ($null -ne $props.Publisher) { [string]$props.Publisher } else { '' }
                uninstallString = $uninstallString
                quietUninstall  = $quietString
                installLocation = $installLocation
                productCode     = $productCode
                hive            = $root.Hive
                keyName         = $key.PSChildName
                keyPath         = $key.PSPath
            }) | Out-Null
        }
    }
    return @($entries)
}

function Get-MenuEntry {
    param([string]$KeyPath)
    $exists = Test-Path -LiteralPath $KeyPath
    return [pscustomobject]@{
        key     = $KeyPath
        exists  = [bool]$exists
        label   = if ($exists) { Get-RegDefault $KeyPath } else { $null }
        icon    = if ($exists) { Get-RegValue -Path $KeyPath -Name 'Icon' } else { $null }
        command = if ($exists) { Get-RegDefault "$KeyPath\command" } else { $null }
    }
}

function Get-CertStoreInfo {
    param([string]$StorePath, [string]$Thumbprint)
    $found = @()
    try {
        $found = @(Get-ChildItem -Path $StorePath -ErrorAction SilentlyContinue |
            Where-Object { $_.Thumbprint -eq $Thumbprint })
    } catch {
        $found = @()
    }
    $subjects = @()
    $notAfter = @()
    foreach ($cert in $found) {
        $subjects += $cert.Subject
        $notAfter += $cert.NotAfter.ToString('o')
    }
    return [pscustomobject]@{
        store      = $StorePath
        found      = ($found.Count -gt 0)
        count      = $found.Count
        subjects   = $subjects
        notAfter   = $notAfter
    }
}

function Get-ServiceInfo {
    param([string]$Name, [string]$InstallDir)
    $svc = Get-CimInstance Win32_Service -Filter ("Name='" + $Name + "'") -ErrorAction SilentlyContinue
    if ($null -eq $svc) {
        return [pscustomobject]@{
            name         = $Name
            installed    = $false
            running      = $false
            state        = 'not-installed'
            startMode    = ''
            displayName  = ''
            binaryPath   = ''
            binaryUnder  = $false
            failureActions = ''
        }
    }
    $pathName = ''
    if ($null -ne $svc.PathName) { $pathName = [string]$svc.PathName }
    $binary = Get-ExeFromCommandLine $pathName
    $binaryFull = Get-FullPathSafe $binary
    $under = $false
    if ($InstallDir -and $binaryFull) { $under = Test-PathUnder -Path $binaryFull -Root $InstallDir }
    $failure = ''
    try { $failure = (& sc.exe qfailure $Name 2>&1 | Out-String).Trim() } catch { $failure = '' }
    return [pscustomobject]@{
        name         = $Name
        installed    = $true
        running      = ([string]$svc.State -eq 'Running')
        state        = [string]$svc.State
        startMode    = [string]$svc.StartMode
        displayName  = [string]$svc.DisplayName
        binaryPath   = $pathName
        binaryFull   = $binaryFull
        binaryUnder  = $under
        failureActions = $failure
    }
}

function Get-DataConfigInfo {
    param([string]$InstallDir)
    $candidates = @()
    if ($InstallDir) {
        $candidates += (Join-Path $InstallDir 'data\config.json')
        $candidates += (Join-Path $InstallDir 'FileUpdate-Data\config.json')
    }
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) {
            $config = $null
            try {
                $config = (Get-Content -LiteralPath $candidate -Raw -Encoding UTF8) | ConvertFrom-Json
            } catch {
                $config = $null
            }
            return [pscustomobject]@{
                path             = $candidate
                exists           = $true
                parsed           = ($null -ne $config)
                webEnabled       = if ($null -ne $config) { [bool]$config.webEnabled } else { $false }
                webPort          = if ($null -ne $config -and $null -ne $config.webPort) { [int]$config.webPort } else { 0 }
                webBind          = if ($null -ne $config) { [string]$config.webBind } else { '' }
                webAllowPathJobs = if ($null -ne $config) { [bool]$config.webAllowPathJobs } else { $false }
                hasWebToken      = if ($null -ne $config -and -not [string]::IsNullOrEmpty([string]$config.webToken)) { $true } else { $false }
            }
        }
    }
    return [pscustomobject]@{
        path             = ($candidates | Select-Object -First 1)
        exists           = $false
        parsed           = $false
        webEnabled       = $false
        webPort          = 0
        webBind          = ''
        webAllowPathJobs = $false
        hasWebToken      = $false
    }
}

function Invoke-Detect {
    $installDir = [string](Get-Payload -Name 'installDir' -Default '')
    $serviceName = [string](Get-Payload -Name 'serviceName' -Default $script:DefaultServiceName)
    $products = Get-PayloadArray -Name 'productNames' -Default $script:DefaultProductNames
    $thumbprint = [string](Get-Payload -Name 'thumbprint' -Default '')
    $processes = Get-ProductProcesses -Names @('FileUpdate', 'FileUpdatePortable', 'FileUpdateCore', 'FileUpdateService', 'javaw')
    $menus = [pscustomobject]@{
        hklmDirectory  = Get-MenuEntry 'HKLM:\Software\Classes\Directory\shell\FileUpdate'
        hklmFile       = Get-MenuEntry 'HKLM:\Software\Classes\*\shell\FileUpdate'
        hkcuDirectory  = Get-MenuEntry 'HKCU:\Software\Classes\Directory\shell\FileUpdate'
        hkcuFile       = Get-MenuEntry 'HKCU:\Software\Classes\*\shell\FileUpdate'
        portableDir    = Get-MenuEntry 'HKCU:\Software\Classes\Directory\shell\FileUpdatePortable'
        portableFile   = Get-MenuEntry 'HKCU:\Software\Classes\*\shell\FileUpdatePortable'
    }
    $certs = [pscustomobject]@{}
    if ($thumbprint) {
        $certs = [pscustomobject]@{
            userRoot        = Get-CertStoreInfo 'Cert:\CurrentUser\Root' $thumbprint
            userPublisher   = Get-CertStoreInfo 'Cert:\CurrentUser\TrustedPublisher' $thumbprint
            machineRoot     = Get-CertStoreInfo 'Cert:\LocalMachine\Root' $thumbprint
            machinePublisher = Get-CertStoreInfo 'Cert:\LocalMachine\TrustedPublisher' $thumbprint
        }
    }
    $isAdmin = $false
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object Security.Principal.WindowsPrincipal($identity)
        $isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch { $isAdmin = $false }
    return [pscustomobject]@{
        elevated        = $isAdmin
        user            = [Environment]::UserName
        computer        = [Environment]::MachineName
        os              = [Environment]::OSVersion.VersionString
        architecture    = $env:PROCESSOR_ARCHITECTURE
        installDir      = $installDir
        installDirExists = if ($installDir) { Test-Path -LiteralPath $installDir } else { $false }
        processes       = $processes
        service         = Get-ServiceInfo -Name $serviceName -InstallDir $installDir
        uninstallEntries = Get-UninstallEntries -Names $products
        menus           = $menus
        certs           = $certs
        dataConfig      = Get-DataConfigInfo -InstallDir $installDir
    }
}

function Stop-MatchingProcesses {
    param([string[]]$ExactPaths, [string]$InstallDir)
    $stopped = @()
    $processes = Get-ProductProcesses -Names @('FileUpdate', 'FileUpdatePortable', 'FileUpdateCore', 'FileUpdateService', 'javaw')
    foreach ($proc in $processes) {
        if ([string]::IsNullOrWhiteSpace($proc.path)) { continue }
        $full = Get-FullPathSafe $proc.path
        $match = $false
        foreach ($exact in $ExactPaths) {
            if ([string]::IsNullOrWhiteSpace($exact)) { continue }
            if ($full -ieq (Get-FullPathSafe $exact)) { $match = $true; break }
        }
        if (-not $match -and $InstallDir -and (Test-PathUnder -Path $full -Root $InstallDir)) { $match = $true }
        if (-not $match) { continue }
        try {
            Stop-Process -Id $proc.pid -Force -ErrorAction Stop
            $stopped += [pscustomobject]@{ pid = $proc.pid; name = $proc.name; path = $full }
        } catch {
            $stopped += [pscustomobject]@{ pid = $proc.pid; name = $proc.name; path = $full; error = $_.Exception.Message }
        }
    }
    if ($stopped.Count -gt 0) { Start-Sleep -Seconds 2 }
    return @($stopped)
}

function Wait-ForPath {
    param([string]$Path, [int]$TimeoutSeconds = 60, [bool]$ShouldExist = $true)
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        $exists = Test-Path -LiteralPath $Path
        if ($exists -eq $ShouldExist) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return ((Test-Path -LiteralPath $Path) -eq $ShouldExist)
}

function Test-SafeInstallDir {
    param([string]$Dir)
    if ([string]::IsNullOrWhiteSpace($Dir)) { return $false }
    if (-not (Test-Path -LiteralPath $Dir)) { return $false }
    $full = (Get-FullPathSafe $Dir).TrimEnd('\')
    if ($full -match '^[A-Za-z]:$') { return $false }
    $scriptRoot = (Get-FullPathSafe (Join-Path $PSScriptRoot '..')).TrimEnd('\')
    if ($full -ieq $scriptRoot) { return $false }
    $markers = @(
        'FileUpdate.exe',
        'Uninstall FileUpdate.exe',
        'resources\app.asar',
        'resources\engine\FileUpdateCore.exe',
        'resources\engine\service\javaw.exe'
    )
    foreach ($marker in $markers) {
        if (Test-Path -LiteralPath (Join-Path $full $marker)) { return $true }
    }
    return $false
}

function Invoke-Reset {
    $installDir = [string](Get-Payload -Name 'installDir' -Default '')
    $artifact = [string](Get-Payload -Name 'artifactPath' -Default '')
    $dryRun = [bool](Get-Payload -Name 'dryRun' -Default $false)
    $removeDir = [bool](Get-Payload -Name 'removeDir' -Default $true)
    $serviceName = [string](Get-Payload -Name 'serviceName' -Default $script:DefaultServiceName)
    $products = Get-PayloadArray -Name 'productNames' -Default $script:DefaultProductNames
    $logPath = [string](Get-Payload -Name 'logPath' -Default '')
    $actions = New-Object System.Collections.ArrayList

    $before = Invoke-Detect
    $exactPaths = @()
    if ($artifact) { $exactPaths += (Get-FullPathSafe $artifact) }

    if (-not $dryRun) {
        $stopped = Stop-MatchingProcesses -ExactPaths $exactPaths -InstallDir $installDir
        foreach ($item in $stopped) {
            $actions.Add([pscustomobject]@{ action = 'stop-process'; pid = $item.pid; name = $item.name; path = $item.path }) | Out-Null
        }
    } else {
        $actions.Add([pscustomobject]@{ action = 'stop-process'; planned = $true; count = @($before.processes | Where-Object {
            $p = $_
            ($p.path -and $installDir -and (Test-PathUnder -Path $p.path -Root $installDir)) -or
            ($p.path -and $artifact -and ((Get-FullPathSafe $p.path) -ieq (Get-FullPathSafe $artifact)))
        }).Count }) | Out-Null
    }

    $entries = Get-UninstallEntries -Names $products
    foreach ($entry in $entries) {
        if ($entry.productCode -and $entry.uninstallString -match '(?i)msiexec') {
            $action = [pscustomobject]@{ action = 'msi-uninstall'; productCode = $entry.productCode; displayName = $entry.displayName; displayVersion = $entry.displayVersion }
            if (-not $dryRun) {
                $msiLog = if ($logPath) { $logPath } else { '' }
                $args = "/x $($entry.productCode) /qn /norestart"
                if ($msiLog) { $args = $args + " /l*v `"$msiLog`"" }
                $proc = Start-Process -FilePath 'msiexec.exe' -ArgumentList $args -Wait -PassThru -WindowStyle Hidden
                $action | Add-Member -NotePropertyName exitCode -NotePropertyValue $proc.ExitCode
            }
            $actions.Add($action) | Out-Null
            continue
        }
        $uninstaller = Get-ExeFromCommandLine $entry.uninstallString
        $uninstallerFull = Get-FullPathSafe $uninstaller
        $allowed = $false
        if ($uninstallerFull -and $installDir -and (Test-PathUnder -Path $uninstallerFull -Root $installDir)) {
            if ((Split-Path -Leaf $uninstallerFull) -ieq 'Uninstall FileUpdate.exe') { $allowed = $true }
        }
        if (-not $allowed -and $uninstallerFull -and (Test-Path -LiteralPath $uninstallerFull)) {
            # Fallback: the exact product DisplayName matched and the uninstaller is
            # signed files from this product; still require the known file name.
            if ((Split-Path -Leaf $uninstallerFull) -ieq 'Uninstall FileUpdate.exe') { $allowed = $true }
        }
        if (-not $allowed) {
            $actions.Add([pscustomobject]@{ action = 'skip-uninstall'; reason = 'uninstaller-not-under-install-dir'; entry = $entry }) | Out-Null
            continue
        }
        $action = [pscustomobject]@{ action = 'nsis-uninstall'; uninstaller = $uninstallerFull; displayName = $entry.displayName; displayVersion = $entry.displayVersion }
        if (-not $dryRun) {
            $proc = Start-Process -FilePath $uninstallerFull -ArgumentList '/S' -Wait -PassThru -WindowStyle Hidden
            $action | Add-Member -NotePropertyName exitCode -NotePropertyValue $proc.ExitCode
            Wait-ForPath -Path $uninstallerFull -TimeoutSeconds 60 -ShouldExist $false | Out-Null
        }
        $actions.Add($action) | Out-Null
    }

    $service = Get-ServiceInfo -Name $serviceName -InstallDir $installDir
    if ($service.installed -and $service.binaryUnder) {
        $action = [pscustomobject]@{ action = 'delete-service'; name = $serviceName; binaryPath = $service.binaryPath }
        if (-not $dryRun) {
            try { Stop-Service -Name $serviceName -Force -ErrorAction SilentlyContinue } catch { }
            Start-Sleep -Milliseconds 700
            $deleteOutput = (& sc.exe delete $serviceName 2>&1 | Out-String).Trim()
            $action | Add-Member -NotePropertyName output -NotePropertyValue $deleteOutput
        }
        $actions.Add($action) | Out-Null
    } elseif ($service.installed) {
        $actions.Add([pscustomobject]@{ action = 'skip-service'; reason = 'service-binary-not-under-install-dir'; binaryPath = $service.binaryPath }) | Out-Null
    }

    $menuTargets = @(
        'HKLM:\Software\Classes\Directory\shell\FileUpdate',
        'HKLM:\Software\Classes\*\shell\FileUpdate',
        'HKCU:\Software\Classes\Directory\shell\FileUpdate',
        'HKCU:\Software\Classes\*\shell\FileUpdate',
        'HKCU:\Software\Classes\Directory\shell\FileUpdatePortable',
        'HKCU:\Software\Classes\*\shell\FileUpdatePortable'
    )
    foreach ($key in $menuTargets) {
        if (-not (Test-Path -LiteralPath $key)) { continue }
        $command = Get-RegDefault "$key\command"
        $exe = Get-ExeFromCommandLine $command
        $exeFull = Get-FullPathSafe $exe
        $owned = $false
        if ($exeFull -and $installDir -and (Test-PathUnder -Path $exeFull -Root $installDir)) { $owned = $true }
        if ($exeFull -and $artifact -and ($exeFull -ieq (Get-FullPathSafe $artifact))) { $owned = $true }
        if (-not $owned) { continue }
        $action = [pscustomobject]@{ action = 'delete-menu'; key = $key; command = $command }
        if (-not $dryRun) {
            try { Remove-Item -LiteralPath $key -Recurse -Force -ErrorAction Stop } catch {
                $action | Add-Member -NotePropertyName error -NotePropertyValue $_.Exception.Message
            }
        }
        $actions.Add($action) | Out-Null
    }

    if ($removeDir -and $installDir -and (Test-Path -LiteralPath $installDir)) {
        if (Test-SafeInstallDir $installDir) {
            $action = [pscustomobject]@{ action = 'remove-install-dir'; path = $installDir }
            if (-not $dryRun) {
                try { Remove-Item -LiteralPath $installDir -Recurse -Force -ErrorAction Stop } catch {
                    $action | Add-Member -NotePropertyName error -NotePropertyValue $_.Exception.Message
                }
            }
            $actions.Add($action) | Out-Null
        } else {
            $actions.Add([pscustomobject]@{ action = 'skip-remove-dir'; reason = 'directory-not-recognized-as-fileupdate-install'; path = $installDir }) | Out-Null
        }
    }

    $after = Invoke-Detect
    return [pscustomobject]@{
        actions = @($actions)
        before  = $before
        after   = $after
        dryRun  = $dryRun
    }
}

function Invoke-Install {
    $kind = [string](Get-Payload -Name 'kind' -Default '')
    $exe = [string](Get-Payload -Name 'exe' -Default '')
    $installDir = [string](Get-Payload -Name 'installDir' -Default '')
    $logPath = [string](Get-Payload -Name 'logPath' -Default '')
    if (-not (Test-Path -LiteralPath $exe)) { throw "artifact not found: $exe" }
    $started = Get-Date
    $exitCode = $null
    if ($kind -eq 'msi') {
        $args = "/i `"$exe`" /qn /norestart"
        if ($installDir) { $args = $args + " APPLICATIONFOLDER=`"$installDir`"" }
        if ($logPath) { $args = $args + " /l*v `"$logPath`"" }
        $proc = Start-Process -FilePath 'msiexec.exe' -ArgumentList $args -Wait -PassThru -WindowStyle Hidden
        $exitCode = $proc.ExitCode
    } elseif ($kind -eq 'nsis') {
        $nsisArgs = if ($installDir) { @('/S', "/D=$installDir") } else { @('/S') }
        $proc = Start-Process -FilePath $exe -ArgumentList $nsisArgs -Wait -PassThru -WindowStyle Hidden
        $exitCode = $proc.ExitCode
    } else {
        throw "install not supported for kind: $kind"
    }
    $elapsed = [int]((Get-Date) - $started).TotalMilliseconds
    $appExe = if ($installDir) { Join-Path $installDir 'FileUpdate.exe' } else { '' }
    if ($appExe) { Wait-ForPath -Path $appExe -TimeoutSeconds 120 -ShouldExist $true | Out-Null }
    $uninstaller = if ($installDir) { Join-Path $installDir 'Uninstall FileUpdate.exe' } else { '' }
    return [pscustomobject]@{
        kind               = $kind
        exitCode           = $exitCode
        durationMs         = $elapsed
        logPath            = $logPath
        installDirExists   = if ($installDir) { Test-Path -LiteralPath $installDir } else { $false }
        appExeExists       = if ($appExe) { Test-Path -LiteralPath $appExe } else { $false }
        uninstallerExists  = if ($uninstaller) { Test-Path -LiteralPath $uninstaller } else { $false }
    }
}

function Invoke-Uninstall {
    $kind = [string](Get-Payload -Name 'kind' -Default '')
    $installDir = [string](Get-Payload -Name 'installDir' -Default '')
    $logPath = [string](Get-Payload -Name 'logPath' -Default '')
    $products = Get-PayloadArray -Name 'productNames' -Default $script:DefaultProductNames
    $entries = Get-UninstallEntries -Names $products
    $started = Get-Date
    $exitCode = $null
    $resolved = $null

    if ($kind -eq 'msi') {
        $entry = $entries | Where-Object { $_.productCode -and $_.uninstallString -match '(?i)msiexec' } | Select-Object -First 1
        if (-not $entry) {
            return [pscustomobject]@{ resolved = $false; reason = 'no-exact-msi-uninstall-entry'; exitCode = $null }
        }
        $resolved = [pscustomobject]@{ type = 'msi'; productCode = $entry.productCode; displayName = $entry.displayName; displayVersion = $entry.displayVersion }
        $args = "/x $($entry.productCode) /qn /norestart"
        if ($logPath) { $args = $args + " /l*v `"$logPath`"" }
        $proc = Start-Process -FilePath 'msiexec.exe' -ArgumentList $args -Wait -PassThru -WindowStyle Hidden
        $exitCode = $proc.ExitCode
    } elseif ($kind -eq 'nsis') {
        $entry = $entries | Where-Object { -not ($_.uninstallString -match '(?i)msiexec') } | Select-Object -First 1
        $uninstaller = ''
        if ($entry) { $uninstaller = Get-ExeFromCommandLine $entry.uninstallString }
        if (-not $uninstaller -and $installDir) {
            $candidate = Join-Path $installDir 'Uninstall FileUpdate.exe'
            if (Test-Path -LiteralPath $candidate) { $uninstaller = $candidate }
        }
        if (-not $uninstaller -or -not (Test-Path -LiteralPath $uninstaller)) {
            return [pscustomobject]@{ resolved = $false; reason = 'no-exact-nsis-uninstaller'; exitCode = $null }
        }
        $resolved = [pscustomobject]@{ type = 'nsis'; uninstaller = $uninstaller; displayName = if ($entry) { $entry.displayName } else { '' } }
        $proc = Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait -PassThru -WindowStyle Hidden
        $exitCode = $proc.ExitCode
        Wait-ForPath -Path $uninstaller -TimeoutSeconds 60 -ShouldExist $false | Out-Null
    } else {
        return [pscustomobject]@{ resolved = $false; reason = 'uninstall-not-supported'; exitCode = $null }
    }

    Start-Sleep -Seconds 2
    return [pscustomobject]@{
        resolved   = $true
        target     = $resolved
        exitCode   = $exitCode
        durationMs = [int]((Get-Date) - $started).TotalMilliseconds
        remaining  = (Invoke-Detect)
    }
}

function Invoke-ServiceRestart {
    $name = [string](Get-Payload -Name 'name' -Default $script:DefaultServiceName)
    $installDir = [string](Get-Payload -Name 'installDir' -Default '')
    $info = Get-ServiceInfo -Name $name -InstallDir $installDir
    if (-not $info.installed) { throw "service not installed: $name" }
    if (-not $info.binaryUnder) { throw "refusing to restart service whose binary is not under the install dir: $($info.binaryPath)" }
    try { Stop-Service -Name $name -Force -ErrorAction Stop } catch { throw "stop service failed: $($_.Exception.Message)" }
    $stopDeadline = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $stopDeadline) {
        $current = Get-ServiceInfo -Name $name -InstallDir $installDir
        if (-not $current.running) { break }
        Start-Sleep -Milliseconds 500
    }
    Start-Sleep -Milliseconds 500
    try { Start-Service -Name $name -ErrorAction Stop } catch { throw "start service failed: $($_.Exception.Message)" }
    $startDeadline = (Get-Date).AddSeconds(60)
    $final = Get-ServiceInfo -Name $name -InstallDir $installDir
    while ((Get-Date) -lt $startDeadline -and -not $final.running) {
        Start-Sleep -Milliseconds 500
        $final = Get-ServiceInfo -Name $name -InstallDir $installDir
    }
    return $final
}

function Invoke-Kill {
    $paths = Get-PayloadArray -Name 'paths' -Default @()
    $installDir = [string](Get-Payload -Name 'installDir' -Default '')
    $stopped = Stop-MatchingProcesses -ExactPaths $paths -InstallDir $installDir
    return [pscustomobject]@{ stopped = @($stopped) }
}

function Invoke-RemoveDir {
    $dir = [string](Get-Payload -Name 'path' -Default '')
    if (-not $dir -or -not (Test-Path -LiteralPath $dir)) {
        return [pscustomobject]@{ removed = $false; reason = 'not-found'; path = $dir }
    }
    if (-not (Test-SafeInstallDir $dir)) {
        return [pscustomobject]@{ removed = $false; reason = 'not-recognized-as-fileupdate-install'; path = $dir }
    }
    Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction Stop
    return [pscustomobject]@{ removed = $true; path = $dir }
}

function Invoke-Signature {
    $paths = Get-PayloadArray -Name 'paths' -Default @()
    $result = @()
    foreach ($path in $paths) {
        if (-not (Test-Path -LiteralPath $path)) {
            $result += [pscustomobject]@{ path = $path; exists = $false }
            continue
        }
        $sig = Get-AuthenticodeSignature -LiteralPath $path
        $signerSubject = ''
        $signerThumbprint = ''
        if ($null -ne $sig.SignerCertificate) {
            $signerSubject = [string]$sig.SignerCertificate.Subject
            $signerThumbprint = [string]$sig.SignerCertificate.Thumbprint
        }
        $file = Get-Item -LiteralPath $path
        $result += [pscustomobject]@{
            path             = $path
            exists           = $true
            status           = [string]$sig.Status
            statusMessage    = [string]$sig.StatusMessage
            signerSubject    = $signerSubject
            signerThumbprint = $signerThumbprint
            size             = $file.Length
            fileVersion      = [string]$file.VersionInfo.FileVersion
            productVersion   = [string]$file.VersionInfo.ProductVersion
            companyName      = [string]$file.VersionInfo.CompanyName
            productName      = [string]$file.VersionInfo.ProductName
        }
    }
    return [pscustomobject]@{ files = $result }
}

function Invoke-CertFile {
    $paths = Get-PayloadArray -Name 'paths' -Default @()
    $result = @()
    foreach ($path in $paths) {
        if (-not (Test-Path -LiteralPath $path)) {
            $result += [pscustomobject]@{ path = $path; exists = $false }
            continue
        }
        try {
            $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($path)
            $result += [pscustomobject]@{
                path      = $path
                exists    = $true
                subject   = [string]$cert.Subject
                thumbprint = [string]$cert.Thumbprint
                notBefore = $cert.NotBefore.ToString('o')
                notAfter  = $cert.NotAfter.ToString('o')
            }
        } catch {
            $result += [pscustomobject]@{ path = $path; exists = $true; error = $_.Exception.Message }
        }
    }
    return [pscustomobject]@{ files = $result }
}

function Invoke-FileInfo {
    $paths = Get-PayloadArray -Name 'paths' -Default @()
    $result = @()
    foreach ($path in $paths) {
        if (-not (Test-Path -LiteralPath $path)) {
            $result += [pscustomobject]@{ path = $path; exists = $false }
            continue
        }
        $item = Get-Item -LiteralPath $path
        $result += [pscustomobject]@{
            path           = $path
            exists         = $true
            size           = $item.Length
            lastWriteTime  = $item.LastWriteTimeUtc.ToString('o')
            fileVersion    = [string]$item.VersionInfo.FileVersion
            productVersion = [string]$item.VersionInfo.ProductVersion
            productName    = [string]$item.VersionInfo.ProductName
            companyName    = [string]$item.VersionInfo.CompanyName
        }
    }
    return [pscustomobject]@{ files = $result }
}

function Open-MsiDatabase {
    param([string]$Path)
    $installer = New-Object -ComObject WindowsInstaller.Installer
    return $installer.GetType().InvokeMember('OpenDatabase', 'InvokeMethod', $null, $installer, @($Path, 0))
}

function Invoke-MsiFiles {
    $path = [string](Get-Payload -Name 'msi' -Default '')
    $db = Open-MsiDatabase $path
    $view = $db.GetType().InvokeMember('OpenView', 'InvokeMethod', $null, $db, @('SELECT `File`,`FileName`,`Sequence`,`FileSize` FROM `File`'))
    $view.GetType().InvokeMember('Execute', 'InvokeMethod', $null, $view, $null) | Out-Null
    $rows = @()
    while ($true) {
        $rec = $view.GetType().InvokeMember('Fetch', 'InvokeMethod', $null, $view, $null)
        if ($null -eq $rec) { break }
        $rows += [pscustomobject]@{
            file     = [string]$rec.GetType().InvokeMember('StringData', 'GetProperty', $null, $rec, @(1))
            fileName = [string]$rec.GetType().InvokeMember('StringData', 'GetProperty', $null, $rec, @(2))
            sequence = [string]$rec.GetType().InvokeMember('StringData', 'GetProperty', $null, $rec, @(3))
            size     = [string]$rec.GetType().InvokeMember('IntegerData', 'GetProperty', $null, $rec, @(4))
        }
    }
    return [pscustomobject]@{ rows = $rows }
}

function Invoke-MsiProperties {
    $path = [string](Get-Payload -Name 'msi' -Default '')
    $db = Open-MsiDatabase $path
    $view = $db.GetType().InvokeMember('OpenView', 'InvokeMethod', $null, $db, @('SELECT `Property`,`Value` FROM `Property`'))
    $view.GetType().InvokeMember('Execute', 'InvokeMethod', $null, $view, $null) | Out-Null
    $rows = @()
    while ($true) {
        $rec = $view.GetType().InvokeMember('Fetch', 'InvokeMethod', $null, $view, $null)
        if ($null -eq $rec) { break }
        $rows += [pscustomobject]@{
            name  = [string]$rec.GetType().InvokeMember('StringData', 'GetProperty', $null, $rec, @(1))
            value = [string]$rec.GetType().InvokeMember('StringData', 'GetProperty', $null, $rec, @(2))
        }
    }
    return [pscustomobject]@{ properties = $rows }
}

# ---------------------------------------------------------------------------
# Main dispatch
# ---------------------------------------------------------------------------

$payload = $null
try {
    $payloadText = [System.IO.File]::ReadAllText($PayloadPath, [System.Text.Encoding]::UTF8)
    if (-not [string]::IsNullOrWhiteSpace($payloadText)) {
        $payload = $payloadText | ConvertFrom-Json
    }
} catch {
    Write-Result ([ordered]@{ ok = $false; error = ("payload parse failed: " + $_.Exception.Message) })
    exit 0
}

try {
    $data = switch ($Action) {
        'detect'          { Invoke-Detect }
        'reset'           { Invoke-Reset }
        'install'         { Invoke-Install }
        'uninstall'       { Invoke-Uninstall }
        'service'         { Get-ServiceInfo -Name ([string](Get-Payload -Name 'name' -Default $script:DefaultServiceName)) -InstallDir ([string](Get-Payload -Name 'installDir' -Default '')) }
        'service-restart' { Invoke-ServiceRestart }
        'menu'            { Invoke-Detect | Select-Object -ExpandProperty menus }
        'cert'            { Invoke-Detect | Select-Object -ExpandProperty certs }
        'signature'       { Invoke-Signature }
        'cert-file'       { Invoke-CertFile }
        'file-info'       { Invoke-FileInfo }
        'msi-files'       { Invoke-MsiFiles }
        'msi-properties'  { Invoke-MsiProperties }
        'kill'            { Invoke-Kill }
        'remove-dir'      { Invoke-RemoveDir }
        default           { throw "unknown action: $Action" }
    }
    Write-Result ([ordered]@{ ok = $true; data = $data })
    exit 0
} catch {
    Write-Result ([ordered]@{ ok = $false; error = $_.Exception.Message; action = $Action; stack = $_.ScriptStackTrace })
    exit 0
}
