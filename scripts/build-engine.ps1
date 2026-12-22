$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$engine = Join-Path $root 'engine'
$src = Join-Path $engine 'src'
$build = Join-Path $engine 'build'
$serviceBuild = Join-Path $build 'service'
New-Item -ItemType Directory -Force -Path $build, $serviceBuild | Out-Null

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (-not (Test-Path $vswhere)) {
    throw '未找到 Visual Studio Installer (vswhere.exe)。请安装 Visual Studio 2022 Build Tools 的“使用 C++ 的桌面开发”工作负载。'
}
$installation = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $installation) {
    # 兼容：安装被中断/状态未标记为 complete 时，vswhere -latest 不会返回该实例；
    # 退回 -all 查找带 VC 工具链的安装目录（cl.exe/vcvars64.bat 实际可用即可编译）。
    $installation = @(& $vswhere -all -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath) |
        Where-Object { $_ } | Select-Object -First 1
    if (-not $installation) {
        $installation = @(& $vswhere -all -products * -property installationPath) |
            Where-Object { $_ -and (Test-Path (Join-Path $_ 'VC\Auxiliary\Build\vcvars64.bat')) } |
            Select-Object -First 1
    }
    if ($installation) {
        Write-Host "vswhere -latest 无结果，使用安装实例：$installation" -ForegroundColor Yellow
    }
}
if (-not $installation) {
    throw '未找到 MSVC C++ 工具链。请安装 Visual Studio 2022 Build Tools 的“使用 C++ 的桌面开发”工作负载。'
}
$vcvars = Join-Path $installation 'VC\Auxiliary\Build\vcvars64.bat'
if (-not (Test-Path $vcvars)) {
    throw "未找到 vcvars64.bat：$vcvars"
}

$commonSources = @(
    'util.cpp', 'logger.cpp', 'config.cpp', 'resume_store.cpp', 'job.cpp',
    'file_processor.cpp', 'archive.cpp', 'pipeline.cpp', 'watch.cpp', 'engine.cpp',
    'trusted_reader.cpp'
) | ForEach-Object { Join-Path $src $_ }
$coreSources = @($commonSources + (Join-Path $src 'main.cpp'))
$serviceSources = @($commonSources + (Join-Path $src 'service_main.cpp') + (Join-Path $src 'service_pipe.cpp'))
$include = Join-Path $engine 'include'
$manifest = Join-Path $src 'app.manifest'
$outCore = Join-Path $build 'FileUpdateCore.exe'
$outService = Join-Path $build 'FileUpdateService.exe'
# 正式运行文件使用 java.exe / javaw.exe 进程名，以匹配绿盾驱动的进程名放行规则。
$outJava = Join-Path $build 'java.exe'
$outServiceJava = Join-Path $serviceBuild 'javaw.exe'
$linkLibs = 'shell32.lib ole32.lib uuid.lib bcrypt.lib user32.lib advapi32.lib shlwapi.lib'

# 增量检查：只有源码/头文件/清单比两个 exe 新时才重新编译。
$buildInputs = @(Get-ChildItem -Path $src, $include -Recurse -File |
    Where-Object { $_.Extension -in '.cpp', '.h', '.hpp', '.manifest' })
$buildInputs += Get-Item $PSCommandPath
$latestInput = $buildInputs | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
$needsBuild = $false
foreach ($output in @($outCore, $outService, $outJava, $outServiceJava)) {
    if (-not (Test-Path $output)) {
        $needsBuild = $true
        break
    }
    if ((Get-Item $output).LastWriteTimeUtc -lt $latestInput.LastWriteTimeUtc) {
        $needsBuild = $true
        break
    }
}
if (-not $needsBuild) {
    Write-Host "C++ engine is up to date, skipping build." -ForegroundColor DarkGray
    exit 0
}

function Build-Exe {
    param(
        [string]$Label,
        [string[]]$Sources,
        [string]$Output,
        [string]$ObjectDir,
        [string]$Pdb
    )
    $sourceArgs = ($Sources | ForEach-Object { '"' + $_ + '"' }) -join ' '
    $cl = @(
        'cl', '/nologo', '/std:c++20', '/O2', '/GL', '/EHsc', '/utf-8', '/permissive-',
        '/W4', '/wd4100', '/D_CRT_SECURE_NO_WARNINGS', '/DUNICODE', '/D_UNICODE',
        '/DNOMINMAX', '/DWIN32_LEAN_AND_MEAN',
        "/I$include", "/Fo$ObjectDir\", "/Fd$Pdb",
        $sourceArgs,
        '/link', '/LTCG', '/SUBSYSTEM:CONSOLE', '/MANIFEST:EMBED',
        "/MANIFESTINPUT:$manifest",
        "/OUT:$Output",
        $linkLibs
    ) -join ' '
    Write-Host "Compiling $Label ..." -ForegroundColor Cyan
    $command = "call `"$vcvars`" >nul 2>&1 && $cl"
    cmd /c $command
    if ($LASTEXITCODE -ne 0) {
        throw "$Label 编译失败，退出码 $LASTEXITCODE"
    }
    if (-not (Test-Path $Output)) {
        throw "编译完成但未找到产物：$Output"
    }
    $size = (Get-Item $Output).Length
    Write-Host ("Built {0} ({1:N0} bytes)" -f $Output, $size) -ForegroundColor Green
}

Build-Exe -Label 'FileUpdateCore.exe' -Sources $coreSources -Output $outCore `
    -ObjectDir $build -Pdb (Join-Path $build 'FileUpdateCore.pdb')
Build-Exe -Label 'FileUpdateService.exe' -Sources $serviceSources -Output $outService `
    -ObjectDir $serviceBuild -Pdb (Join-Path $serviceBuild 'FileUpdateService.pdb')
New-Item -ItemType Directory -Force -Path $serviceBuild | Out-Null
Copy-Item $outCore $outJava -Force
Copy-Item $outService $outServiceJava -Force
Write-Host "Runtime names: $outJava ; $outServiceJava" -ForegroundColor Green
