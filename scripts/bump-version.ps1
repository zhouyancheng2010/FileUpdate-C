$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$packagePath = Join-Path $root 'package.json'
$package = Get-Content -LiteralPath $packagePath -Raw | ConvertFrom-Json
$current = [string]$package.version

if ($current -notmatch '^(\d+)\.(\d+)\.(\d+)$') {
    throw "Unsupported current version: $current"
}

$next = "$($matches[1]).$($matches[2]).$([int]$matches[3] + 1)"
Write-Host "Auto bump version: $current -> $next"

& (Join-Path $PSScriptRoot 'set-version.ps1') -Version $next
if ($LASTEXITCODE -ne 0) {
    throw "set-version.ps1 failed with exit code $LASTEXITCODE"
}

Write-Host "Version is now $next"
