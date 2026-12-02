$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $root 'dist'
$subject = 'CN=FileUpdate Self-Signed'
$thumbprint = '61901A0CA21455F60A7A188EEC1E9AB0757788D5'

$cert = Get-ChildItem Cert:\CurrentUser\My |
    Where-Object { $_.Thumbprint -eq $thumbprint -or $_.Subject -like "*$subject*" } |
    Select-Object -First 1
if (-not $cert) {
    throw "Code signing certificate not found. Expected $subject / $thumbprint"
}

$signtool = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin' -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -like '*\x64\signtool.exe' } |
    Select-Object -First 1 -ExpandProperty FullName
if (-not $signtool) {
    throw 'signtool.exe not found in Windows Kits.'
}

# Signing changes the installer hash; remove stale blockmaps that no longer match.
Get-ChildItem $dist -File -Filter '*.blockmap' -ErrorAction SilentlyContinue |
    Remove-Item -Force -ErrorAction SilentlyContinue

$files = @()
$files += Get-ChildItem $dist -File -Filter 'FileUpdate-Setup-*.exe' -ErrorAction SilentlyContinue
$files += Get-ChildItem $dist -File -Filter 'FileUpdate-Portable-*.exe' -ErrorAction SilentlyContinue
$files += Get-ChildItem $dist -File -Filter 'FileUpdate-*-x64.msi' -ErrorAction SilentlyContinue
$files += Get-ChildItem $dist -Directory -Filter 'FileUpdate-Portable-*' -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.FullName 'FileUpdate.exe' } | Where-Object { Test-Path -LiteralPath $_ } | ForEach-Object { Get-Item -LiteralPath $_ }
$appExe = Join-Path $dist 'win-unpacked\FileUpdate.exe'
if (Test-Path -LiteralPath $appExe) { $files += Get-Item -LiteralPath $appExe }

if (-not $files) {
    throw "No release artifacts found under $dist"
}

foreach ($file in $files) {
    & $signtool sign /fd sha256 /sha1 $cert.Thumbprint `
        /d 'FileUpdate' `
        /du 'https://github.com/zhouyancheng2010/FileUpdate-C' `
        $file.FullName
    if ($LASTEXITCODE -ne 0) {
        throw "signtool failed for $($file.FullName), exit $LASTEXITCODE"
    }
    $sig = Get-AuthenticodeSignature -LiteralPath $file.FullName
    Write-Host "Signed: $($file.Name) status=$($sig.Status)"
}

Write-Host 'Code signing completed (self-signed certificate).'
Write-Host 'Other machines must trust FileUpdate-SelfSigned.cer to avoid publisher warnings.'
