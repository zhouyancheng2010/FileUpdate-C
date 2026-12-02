$root = Split-Path -Parent $PSScriptRoot
$core = Join-Path $root 'engine\build\FileUpdateCore.exe'
$javaName = Join-Path $root 'engine\build\java.exe'
Copy-Item $core $javaName -Force
$env:FU_ENGINE_PATH = $javaName
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Set-Location $root
Write-Host "Diagnostic engine: $javaName"
& (Join-Path $root 'node_modules\electron\dist\electron.exe') $root
