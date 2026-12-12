param(

    [string]$JavaVersion = '0.0.2',

    [switch]$SkipCpp,

    [switch]$SkipJava

)



$ErrorActionPreference = 'Stop'

$cpp = $PSScriptRoot
$root = Split-Path -Parent $cpp
$java = Join-Path $root 'FileUpdate-optimized'

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'



function Step($text) {

    Write-Host ''

    Write-Host ('=== ' + $text + ' ===') -ForegroundColor Cyan

}



function Require-Path($path, $name) {

    if (-not (Test-Path -LiteralPath $path)) {

        throw ("缺少{0}：{1}" -f $name, $path)

    }

}



if (-not $SkipCpp) {

    Step '1/4 自动升级版本'

    Push-Location $cpp

    try {

        & npm.cmd run version:bump

        if ($LASTEXITCODE -ne 0) { throw 'C++ 版本号自动升级失败' }



        Step '2/4 构建 C++ 引擎'

        & npm.cmd run build:engine

        if ($LASTEXITCODE -ne 0) { throw 'C++ 引擎构建失败' }



        Step '3/4 打包 C++ NSIS + MSI + 单文件便携版 + 解压目录'

        $version = (Get-Content (Join-Path $cpp 'package.json') -Raw | ConvertFrom-Json).version

        $electronDist = Join-Path $cpp 'node_modules\electron\dist'

        $builder = Join-Path $cpp 'node_modules\.bin\electron-builder.cmd'

        Require-Path $electronDist 'Electron 运行时'

        Require-Path $builder 'electron-builder'



        & node (Join-Path $cpp 'scripts\patch-msi-template.js')

        if ($LASTEXITCODE -ne 0) { throw 'MSI 模板补丁失败' }



        $env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'

        & $builder --win --config (Join-Path $cpp 'electron-builder.yml') --config.electronDist=$electronDist --publish never

        if ($LASTEXITCODE -ne 0) { throw 'C++ electron-builder 打包失败' }

        Step '3.1 自签名代码签名（Setup / MSI / Portable / app）'
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $cpp 'scripts\sign-windows.ps1')
        if ($LASTEXITCODE -ne 0) { throw '自签名代码签名失败' }

        $unpacked = Join-Path $cpp 'dist\win-unpacked'

        Require-Path $unpacked 'win-unpacked'

        $folder = Join-Path $cpp ("dist\FileUpdate-Portable-{0}" -f $version)

        # 先停止正在占用文件夹便携版数据的进程，避免 Remove-Item 被 Lock 卡住。

        Get-Process FileUpdate -ErrorAction SilentlyContinue |

            Where-Object { $_.Path -and $_.Path.StartsWith($folder, [StringComparison]::OrdinalIgnoreCase) } |

            Stop-Process -Force -ErrorAction SilentlyContinue

        Start-Sleep -Seconds 2



        # 保留用户已有的 FileUpdate-Data；打包产物本身不带数据。

        $dataTemp = Join-Path $env:TEMP ("fu-portable-data-" + $stamp)

        if (Test-Path (Join-Path $folder 'FileUpdate-Data')) {

            if (Test-Path $dataTemp) { Remove-Item $dataTemp -Recurse -Force }

            Move-Item (Join-Path $folder 'FileUpdate-Data') $dataTemp -Force

        }

        if (Test-Path $folder) {

            Remove-Item $folder -Recurse -Force -ErrorAction Stop

        }

        Copy-Item $unpacked $folder -Recurse -Force



        $csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'

        $launcherSource = Join-Path $cpp 'tools\FileUpdatePortableLauncher.cs'

        $launcherIcon = Join-Path $cpp 'build\icon.ico'

        Require-Path $csc 'C# 编译器'

        Require-Path $launcherSource '便携版启动器源码'

        Require-Path $launcherIcon '启动器图标'

        $launcherOut = Join-Path $folder 'FileUpdatePortable.exe'
        & $csc /nologo /target:winexe "/win32icon:$launcherIcon" "/out:$launcherOut" /r:System.dll $launcherSource

        if ($LASTEXITCODE -ne 0) { throw '便携版启动器编译失败' }

        # 启动器是在 electron-builder 之后才编译的，前面的 sign-windows 扫不到它；
        # 必须在压缩目录前单独签名，否则文件夹便携版里的启动器是未签名状态。
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $cpp 'scripts\sign-windows.ps1') -Paths $launcherOut
        if ($LASTEXITCODE -ne 0) { throw '便携版启动器签名失败' }



        @'

FileUpdate 便携文件夹版

====================

双击 FileUpdatePortable.exe 启动。

不要直接双击 FileUpdate.exe。

数据保存在 FileUpdate-Data。

整个文件夹一起移动。

'@ | Set-Content (Join-Path $folder '使用说明.txt') -Encoding UTF8



        $zip = Join-Path $cpp ("dist\FileUpdate-Portable-{0}-Folder.zip" -f $version)

        if (Test-Path $zip) { Remove-Item $zip -Force }

        Compress-Archive -Path (Join-Path $folder '*') -DestinationPath $zip -CompressionLevel Optimal

        if (Test-Path $dataTemp) {

            Move-Item $dataTemp (Join-Path $folder 'FileUpdate-Data') -Force

        }

        Write-Host ("C++ 安装版: " + (Join-Path $cpp ("dist\FileUpdate-Setup-{0}-x64.exe" -f $version)))

        Write-Host ("C++ MSI: " + (Join-Path $cpp ("dist\FileUpdate-{0}-x64.msi" -f $version)))

        Write-Host ("C++ 单文件便携版: " + (Join-Path $cpp ("dist\FileUpdate-Portable-{0}.exe" -f $version)))

        Write-Host ("C++ 文件夹便携版: " + $folder)

        Write-Host ("C++ 文件夹便携版 zip: " + $zip)

        & node (Join-Path $cpp 'scripts\make-update-manifest.js')
        if ($LASTEXITCODE -ne 0) { throw 'update.json 生成失败' }

    } finally {

        Pop-Location

    }

}



if (-not $SkipJava) {

    Step '4/5 编译 Java 进度启动器'

    $csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'

    $progressSource = Join-Path $java 'tools\FileUpdateProgress.cs'

    $progressOutput = Join-Path $java 'src\main\resources\runtime\FileUpdateProgress.exe'

    Require-Path $csc 'C# 编译器'

    Require-Path $progressSource 'Java 进度启动器源码'

    & $csc /nologo /target:winexe /out:$progressOutput /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Core.dll $progressSource

    if ($LASTEXITCODE -ne 0) { throw 'FileUpdateProgress.exe 编译失败' }



    Step '5/5 打包 Java 部署包'

    Push-Location $java

    try {

        & mvn.cmd -o -DskipTests package

        if ($LASTEXITCODE -ne 0) { throw 'Java Maven 打包失败（可先联网执行一次 mvn package）' }

        $jar = Join-Path $java 'target\FileUpdate.jar'

        Require-Path $jar 'Java jar'



        $deployDir = Join-Path $java 'deploy\FileUpdate-optimized'

        New-Item -ItemType Directory -Force -Path (Join-Path $deployDir 'config') | Out-Null

        Copy-Item $jar (Join-Path $deployDir 'FileUpdate-optimized.jar') -Force



        $release = Join-Path $java ("release\FileUpdate-optimized-{0}" -f $JavaVersion)

        if (Test-Path $release) { Remove-Item $release -Recurse -Force }

        New-Item -ItemType Directory -Force -Path (Join-Path $release 'config') | Out-Null

        Copy-Item $jar (Join-Path $release 'FileUpdate-optimized.jar') -Force

        Copy-Item (Join-Path $java 'deploy\FileUpdate-optimized\FileUpdate-optimized.exe') (Join-Path $release 'FileUpdate-optimized.exe') -Force -ErrorAction SilentlyContinue

        Copy-Item (Join-Path $java 'deploy\FileUpdate-optimized\FileUpdate-optimized.xml') (Join-Path $release 'FileUpdate-optimized.xml') -Force -ErrorAction SilentlyContinue

        Copy-Item (Join-Path $java 'deploy\FileUpdate-optimized\config\application.yml') (Join-Path $release 'config\application.yml') -Force



        $rar = 'C:\ProgramData\FileUpdate-optimized\runtime\tools\Rar.exe'

        $rarOut = Join-Path $java ("release\FileUpdate-optimized-{0}-deploy.rar" -f $JavaVersion)

        if (Test-Path $rarOut) { Remove-Item $rarOut -Force }

        if (Test-Path $rar) {

            Push-Location $release

            try {

                & $rar a -m5 -r $rarOut '*'

                if ($LASTEXITCODE -ne 0) { throw 'RAR 打包失败' }

            } finally {

                Pop-Location

            }

        } else {

            $rarOut = Join-Path $java ("release\FileUpdate-optimized-{0}-deploy.zip" -f $JavaVersion)

            if (Test-Path $rarOut) { Remove-Item $rarOut -Force }

            Compress-Archive -Path (Join-Path $release '*') -DestinationPath $rarOut -CompressionLevel Optimal

        }

        Write-Host ("Java 部署目录: " + $release)

        Write-Host ("Java 部署包: " + $rarOut)

    } finally {

        Pop-Location

    }

}



Step '完成'

Write-Host '所有产物已生成。'

Write-Host ('构建时间：' + $stamp)

