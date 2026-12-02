param(
    [Parameter(Mandatory = $true)]
    [string]$Version
)

$ErrorActionPreference = 'Stop'

if ($Version -notmatch '^\d+\.\d+\.\d+$') {
    throw "Version must be x.y.z, for example 1.0.1"
}

$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

Write-Host "Setting FileUpdate version to $Version"

# package.json and package-lock.json; do not create a Git tag automatically.
$currentVersion = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
if ($currentVersion -ne $Version) {
    & npm version $Version --no-git-tag-version --allow-same-version
    if ($LASTEXITCODE -ne 0) {
        throw "npm version failed with exit code $LASTEXITCODE"
    }
} else {
    Write-Host "package.json already at $Version"
}

function Replace-InFile {
    param(
        [string]$RelativePath,
        [string]$Pattern,
        [string]$Replacement
    )

    $path = Join-Path $root $RelativePath
    if (-not (Test-Path -LiteralPath $path)) {
        Write-Host "Skip missing file: $RelativePath"
        return
    }

    $text = [System.IO.File]::ReadAllText($path)
    $updated = [System.Text.RegularExpressions.Regex]::Replace($text, $Pattern, $Replacement)
    if ($updated -ne $text) {
        [System.IO.File]::WriteAllText($path, $updated, [System.Text.UTF8Encoding]::new($false))
        Write-Host "Updated: $RelativePath"
    }
}

Replace-InFile 'engine/src/engine.cpp' `
    'constexpr const char\* kVersion = "[^"]+";' `
    "constexpr const char* kVersion = `"$Version`";"

Replace-InFile 'engine/src/main.cpp' `
    'FileUpdateCore \d+\.\d+\.\d+' `
    "FileUpdateCore $Version"

Replace-InFile 'engine/src/app.manifest' `
    'version="\d+\.\d+\.\d+\.\d+"' `
    "version=`"$Version.0`""

# Renderer fallbacks: info.version || 'x.y.z'
Replace-InFile 'src/renderer/app.js' `
    "\|\| '\d+\.\d+\.\d+'" `
    "|| '$Version'"

# Desktop HTML fallback labels.
Replace-InFile 'src/renderer/index.html' `
    '>v\d+\.\d+\.\d+<' `
    ">v$Version<"
Replace-InFile 'src/renderer/index.html' `
    '(id="aboutVersion">)[^<]+' `
    "`${1}$Version"

# Web footer fallback label.
Replace-InFile 'src/web/index.html' `
    '(id="webVersion">)v\d+\.\d+\.\d+' `
    "`${1}v$Version"

# Documentation examples.
Replace-InFile 'README.md' `
    'FileUpdate-Setup-\d+\.\d+\.\d+-x64\.exe' `
    "FileUpdate-Setup-$Version-x64.exe"
Replace-InFile 'README.md' `
    'FileUpdate-Portable-\d+\.\d+\.\d+' `
    "FileUpdate-Portable-$Version"
Replace-InFile 'docs/零基础SOP.md' `
    'FileUpdate-Setup-\d+\.\d+\.\d+-x64\.exe' `
    "FileUpdate-Setup-$Version-x64.exe"

Write-Host "Version updated to $Version."
Write-Host "Next: npm run build:win"
