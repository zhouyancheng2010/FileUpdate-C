param(
    [switch]$KeepTestData
)

$ErrorActionPreference = 'SilentlyContinue'
$service = 'FileUpdateService'
$installDirs = @(
    'C:\Program Files\FileUpdate',
    'D:\Program Files\FileUpdate',
    'D:\FileUpdate'
)
$testRoot = 'I:\Temp\FileUpdate-Regression'

Write-Host '=== FileUpdate local regression reset ==='

# 1. stop processes
Get-Process FileUpdate, FileUpdatePortable, FileUpdateCore -ErrorAction SilentlyContinue |
    Stop-Process -Force
Start-Sleep -Seconds 1

# 2. MSI uninstall entries
$uninstallRoots = @(
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
$products = Get-ItemProperty $uninstallRoots -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName -like 'FileUpdate*' -and $_.UninstallString -like '*msiexec*' }
foreach ($product in $products) {
    Write-Host "Removing MSI product $($product.PSChildName)"
    Start-Process msiexec.exe -ArgumentList @('/x', $product.PSChildName, '/qn', '/norestart') -Wait
}
Start-Sleep -Seconds 2

# 3. NSIS uninstaller
$nsisUninstallers = @(
    'C:\Program Files\FileUpdate\Uninstall FileUpdate.exe',
    'D:\Program Files\FileUpdate\Uninstall FileUpdate.exe'
)
foreach ($uninstaller in $nsisUninstallers) {
    if (Test-Path -LiteralPath $uninstaller) {
        Write-Host "Removing NSIS install: $uninstaller"
        Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait
        Start-Sleep -Seconds 2
    }
}

# 4. service
Stop-Service -Name $service -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 500
& sc.exe delete $service | Out-Null
Start-Sleep -Seconds 1

# 5. directories
foreach ($dir in $installDirs) {
    if (Test-Path -LiteralPath $dir) {
        Write-Host "Removing $dir"
        Remove-Item -LiteralPath $dir -Recurse -Force
    }
}
foreach ($dir in @('C:\ProgramData\FileUpdateService', 'D:\ProgramData\FileUpdateService')) {
    if (Test-Path -LiteralPath $dir) {
        Remove-Item -LiteralPath $dir -Recurse -Force
    }
}

# 6. context menu
foreach ($key in @(
    'HKCU:\Software\Classes\Directory\shell\FileUpdate',
    'HKCU:\Software\Classes\*\shell\FileUpdate',
    'HKLM:\Software\Classes\Directory\shell\FileUpdate',
    'HKLM:\Software\Classes\*\shell\FileUpdate'
)) {
    if (Test-Path $key) { Remove-Item $key -Recurse -Force }
}

# 7. test data
if (-not $KeepTestData -and (Test-Path -LiteralPath $testRoot)) {
    Remove-Item -LiteralPath $testRoot -Recurse -Force
}

# 8. verify
$remaining = @()
if (Get-Service $service -ErrorAction SilentlyContinue) { $remaining += 'service' }
if (Get-Process FileUpdate, FileUpdatePortable, FileUpdateCore -ErrorAction SilentlyContinue) { $remaining += 'process' }
foreach ($dir in $installDirs) { if (Test-Path -LiteralPath $dir) { $remaining += $dir } }
foreach ($key in @(
    'HKCU:\Software\Classes\Directory\shell\FileUpdate',
    'HKLM:\Software\Classes\Directory\shell\FileUpdate'
)) { if (Test-Path $key) { $remaining += $key } }

if ($remaining.Count -eq 0) {
    Write-Host 'RESET CLEAN'
    exit 0
}

Write-Host ('RESET NOT CLEAN: ' + ($remaining -join ', '))
exit 1
