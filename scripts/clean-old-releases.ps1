$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $root 'dist'
$packagePath = Join-Path $root 'package.json'

if (-not (Test-Path -LiteralPath $dist)) {
    return
}

$version = (Get-Content -LiteralPath $packagePath -Raw | ConvertFrom-Json).version
if (-not $version) {
    throw "Cannot read version from $packagePath"
}

# Keep the installer/blockmap for the version currently in package.json.
# Remove older FileUpdate-Setup-* artifacts so dist only contains the current release.
Get-ChildItem -LiteralPath $dist -File -Filter 'FileUpdate-Setup-*' -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -notlike "*$version*" } |
    ForEach-Object {
        Remove-Item -LiteralPath $_.FullName -Force
        Write-Host "Removed old release artifact: $($_.Name)"
    }

Get-ChildItem -LiteralPath $dist -File -Filter 'FileUpdate-Portable-*' -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -notlike "*$version*" } |
    ForEach-Object {
        Remove-Item -LiteralPath $_.FullName -Force
        Write-Host "Removed old portable artifact: $($_.Name)"
    }

Get-ChildItem -LiteralPath $dist -File -Filter '*.blockmap' -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -notlike "*$version*" } |
    ForEach-Object {
        Remove-Item -LiteralPath $_.FullName -Force
        Write-Host "Removed old blockmap: $($_.Name)"
    }

$debugFile = Join-Path $dist 'builder-debug.yml'
if (Test-Path -LiteralPath $debugFile) {
    Remove-Item -LiteralPath $debugFile -Force
    Write-Host "Removed temporary file: builder-debug.yml"
}

Write-Host "Current release version: $version"
