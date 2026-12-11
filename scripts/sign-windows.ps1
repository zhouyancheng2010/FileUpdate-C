#Requires -Version 5.1
<#
.SYNOPSIS
    FileUpdate 发布产物 Authenticode 签名/验签。

.DESCRIPTION
    对 dist 下的安装包、单文件便携版、文件夹便携版（包括启动器
    FileUpdatePortable.exe 与 resources\engine 下的内嵌引擎二进制）签名，并逐项
    验证签名者指纹。

    1.0.22 变更：
      * 增加文件夹便携版启动器（FileUpdatePortable.exe）与
        resources\engine\**\*.exe / *.dll（java.exe、service\javaw.exe、
        tools\7z.exe、tools\Rar.exe、tools\7z.dll）的签名与验签。
      * 验签接受 Valid / UnknownError / NotTrusted + 固定指纹：自签名证书
        默认不再导入机器根存储，签名正确时状态通常是 UnknownError。
      * 已由本证书签名的文件会跳过（重复签名会追加签名块），可用 -Force 强制。
      * -Paths 可对任意文件签名/验签（测试与手工修复用）。

    注意：安装包（Setup/MSI/单文件便携版）内嵌的引擎二进制在构建阶段由
    scripts/after-pack-sign.js（electron-builder afterSign 钩子）签名；本脚本
    负责安装包本身以及“文件夹便携版”目录中的文件。文件夹便携版启动器是在
    electron-builder 之后编译的，因此打包脚本必须在编译启动器、复制目录之后
    再调用一次本脚本（见 docs/安装与卸载安全策略-1.0.22.md）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\sign-windows.ps1

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\sign-windows.ps1 -Paths .\dist\win-unpacked\resources\engine\java.exe
#>
[CmdletBinding()]
param(
    [string[]]$Paths = @(),
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $root 'dist'
$subject = 'CN=FileUpdate Self-Signed'
$thumbprint = '61901A0CA21455F60A7A188EEC1E9AB0757788D5'
$acceptedStatus = @('Valid', 'UnknownError', 'NotTrusted')

$cert = Get-ChildItem Cert:\CurrentUser\My |
    Where-Object { $_.Thumbprint -eq $thumbprint -or $_.Subject -like "*$subject*" } |
    Select-Object -First 1
if (-not $cert) {
    throw "Code signing certificate not found. Expected $subject / $thumbprint"
}
if ($cert.Thumbprint -ne $thumbprint) {
    throw "Unexpected signing certificate thumbprint: $($cert.Thumbprint) (expected $thumbprint)"
}

function Find-Signtool {
    $fromPath = Get-Command signtool.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($fromPath) { return $fromPath.Source }
    $sdk = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin' -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -like '*\x64\signtool.exe' } |
        Select-Object -First 1 -ExpandProperty FullName
    return $sdk
}

$signtool = Find-Signtool
if (-not $signtool) {
    throw 'signtool.exe not found in PATH or Windows Kits.'
}

function Get-SignatureInfo {
    param([Parameter(Mandatory = $true)][string]$File)
    $sig = Get-AuthenticodeSignature -LiteralPath $File
    $signerThumbprint = ''
    if ($sig.SignerCertificate) { $signerThumbprint = [string]$sig.SignerCertificate.Thumbprint }
    $ok = ($signerThumbprint -eq $thumbprint) -and ($acceptedStatus -contains [string]$sig.Status)
    return [pscustomobject]@{
        Ok         = $ok
        Status     = [string]$sig.Status
        Thumbprint = $signerThumbprint
        Message    = [string]$sig.StatusMessage
    }
}

$targets = New-Object System.Collections.Generic.List[string]
function Add-Target {
    param([string]$Path)
    if (-not $Path) { return }
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.PSIsContainer) { return }
    if (-not $targets.Contains($item.FullName)) { $targets.Add($item.FullName) }
}

function Add-EngineTargets {
    param([string]$BaseDir)
    if (-not (Test-Path -LiteralPath $BaseDir)) { return }
    # 只签 PE 文件；7z.dll 也可携带 Authenticode 签名。
    Get-ChildItem -LiteralPath $BaseDir -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Extension -in '.exe', '.dll' -and $_.FullName -notmatch '\\tools\\' } |
        ForEach-Object { Add-Target $_.FullName }
}

if ($Paths.Count -gt 0) {
    foreach ($candidate in $Paths) {
        if (-not (Test-Path -LiteralPath $candidate)) {
            throw "File not found: $candidate"
        }
        Add-Target (Resolve-Path -LiteralPath $candidate).Path
    }
} else {
    if (-not (Test-Path -LiteralPath $dist)) {
        throw "No release artifacts found: $dist does not exist"
    }

    # 安装包 / 单文件便携版 / MSI
    Get-ChildItem $dist -File -Filter 'FileUpdate-Setup-*.exe' -ErrorAction SilentlyContinue | ForEach-Object { Add-Target $_.FullName }
    Get-ChildItem $dist -File -Filter 'FileUpdate-Portable-*.exe' -ErrorAction SilentlyContinue | ForEach-Object { Add-Target $_.FullName }
    Get-ChildItem $dist -File -Filter 'FileUpdate-*-x64.msi' -ErrorAction SilentlyContinue | ForEach-Object { Add-Target $_.FullName }

    # 文件夹便携版：启动器 + 内嵌引擎
    Get-ChildItem $dist -Directory -Filter 'FileUpdate-Portable-*' -ErrorAction SilentlyContinue | ForEach-Object {
        Add-Target (Join-Path $_.FullName 'FileUpdatePortable.exe')
        Add-Target (Join-Path $_.FullName 'FileUpdate.exe')
        Add-EngineTargets (Join-Path $_.FullName 'resources\engine')
    }

    # win-unpacked（便携目录的来源）：应用 exe + 内嵌引擎
    Add-Target (Join-Path $dist 'win-unpacked\FileUpdate.exe')
    Add-EngineTargets (Join-Path $dist 'win-unpacked\resources\engine')
}

if ($targets.Count -eq 0) {
    throw "No release artifacts found under $dist"
}

# Signing changes the installer hash; remove stale blockmaps that no longer match.
Get-ChildItem $dist -File -Filter '*.blockmap' -ErrorAction SilentlyContinue |
    Remove-Item -Force -ErrorAction SilentlyContinue

$signed = 0
$skipped = 0
foreach ($file in $targets) {
    $before = Get-SignatureInfo -File $file
    if (-not $Force -and $before.Ok) {
        Write-Host "Already signed: $file (status=$($before.Status))"
        $skipped++
        continue
    }

    & $signtool sign /fd sha256 /sha1 $cert.Thumbprint `
        /d 'FileUpdate' `
        /du 'https://github.com/zhouyancheng2010/FileUpdate-C' `
        $file
    if ($LASTEXITCODE -ne 0) {
        throw "signtool failed for $file, exit $LASTEXITCODE"
    }

    # Never report success for an artifact that is not actually signed by the
    # expected certificate. UnknownError/NotTrusted is accepted because the
    # self-signed certificate is not imported into the machine root by default.
    $after = Get-SignatureInfo -File $file
    if (-not $after.Ok) {
        throw "Signature verification failed for ${file}: status=$($after.Status) thumbprint=$($after.Thumbprint)"
    }
    Write-Host "Signed: $file status=$($after.Status) thumbprint=$($after.Thumbprint)"
    $signed++
}

Write-Host ("Code signing completed: signed={0}, already-signed={1}, total={2}" -f $signed, $skipped, $targets.Count)
Write-Host 'Other machines must trust FileUpdate-SelfSigned.cer to avoid publisher warnings;'
Write-Host 'the installer no longer imports it automatically (see docs/安装与卸载安全策略-1.0.22.md).'
