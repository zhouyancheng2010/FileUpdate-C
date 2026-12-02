$ErrorActionPreference = 'Stop'

$service = 'FileUpdateService'

$scriptDir = [IO.Path]::GetFullPath($PSScriptRoot)
$bin = Join-Path $scriptDir 'javaw.exe'

if (-not (Test-Path -LiteralPath $bin)) {

    Write-Error "Service binary not found: $bin"

    exit 2

}



# 单根目录策略：程序和数据都在安装根目录下，卸载时可以整目录清理。

$installRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $scriptDir))

$dataDir = Join-Path $installRoot 'data'

$configPath = Join-Path $dataDir 'config.json'

New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

# 安装包内自带自签名证书，安装时由管理员/SYSTEM 导入本机受信任存储。
# 只导入本项目的固定证书，避免把任意证书写入根存储。
$certificateThumbprint = '61901A0CA21455F60A7A188EEC1E9AB0757788D5'
$certificatePath = Join-Path $installRoot 'resources\cert\FileUpdate-SelfSigned.cer'
if (Test-Path -LiteralPath $certificatePath) {
    try {
        $certificate = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($certificatePath)
        if ($certificate.Thumbprint -eq $certificateThumbprint) {
            & certutil.exe -addstore -f Root $certificatePath | Out-Null
            & certutil.exe -addstore -f TrustedPublisher $certificatePath | Out-Null
        }
    } catch {
        Write-Warning "自签名证书导入失败：$($_.Exception.Message)"
    }
}



# 从旧版 ProgramData/服务目录迁移配置、历史、续跑和上传数据。

# 迁移完成后删除旧目录，服务不再依赖 C:\ProgramData 指针。

if (-not (Test-Path -LiteralPath $configPath)) {

    $legacyDirs = @(

        (Join-Path $env:ProgramData 'FileUpdateService'),

        'D:\ProgramData\FileUpdateService'

    ) | Select-Object -Unique

    foreach ($legacy in $legacyDirs) {

        if ($legacy -eq $dataDir) { continue }

        $legacyConfig = Join-Path $legacy 'config.json'

        if (Test-Path -LiteralPath $legacyConfig) {

            foreach ($name in @('config.json', 'history.json')) {

                $source = Join-Path $legacy $name

                if (Test-Path -LiteralPath $source) {

                    Copy-Item -LiteralPath $source -Destination (Join-Path $dataDir $name) -Force

                }

            }

            foreach ($name in @('logs', 'resume', 'web-uploads')) {

                $source = Join-Path $legacy $name

                if (Test-Path -LiteralPath $source) {

                    Copy-Item -LiteralPath $source -Destination $dataDir -Recurse -Force -ErrorAction SilentlyContinue

                }

            }

            break

        }

    }

    foreach ($legacy in $legacyDirs) {

        if ($legacy -ne $dataDir -and (Test-Path -LiteralPath $legacy)) {

            Remove-Item -LiteralPath $legacy -Recurse -Force -ErrorAction SilentlyContinue

        }

    }

}



if (-not (Test-Path -LiteralPath $configPath)) {

    # 服务模式默认开启 Web 和自动监控，浏览器可在桌面端关闭后继续使用。

    $publicDocuments = Join-Path $env:PUBLIC 'Documents\FileUpdate'

    @{

        webEnabled = $true

        webBind = '127.0.0.1'

        webPort = 980

        autoStartWatch = $true

        sourceDir = (Join-Path $publicDocuments 'Source')

        outputDir = (Join-Path $publicDocuments 'Output')

    } | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding UTF8

}



# 安装目录位于 Program Files 时，授予普通用户对 data 的修改权限，

# 让桌面端和 SYSTEM 服务可以共用同一份配置/历史/日志。

# 首次安装/换机后，默认监控目录和输出目录还不存在；先创建再启动服务，
# 否则服务会一直提示“监控目录不存在”，用户看到监控默认未开启。
$configData = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
foreach ($dir in @($configData.sourceDir, $configData.outputDir)) {
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
}

try {

    & icacls.exe $dataDir /grant '*S-1-5-32-545:(OI)(CI)M' /T /C | Out-Null

} catch {}



try {

    Stop-Service -Name $service -Force -ErrorAction SilentlyContinue

} catch {}

try {

    & sc.exe delete $service | Out-Null

} catch {}

Start-Sleep -Milliseconds 600

New-Service -Name $service -BinaryPathName ('"' + $bin + '"') `
    -DisplayName 'FileUpdate 文件下载服务' -StartupType Automatic | Out-Null

& sc.exe description $service 'FileUpdate C++ 文件下载与目录监控服务（SCM 自动重启守护）' | Out-Null

& sc.exe failure $service reset= 86400 actions= restart/5000/restart/10000/restart/30000 | Out-Null

for ($attempt = 0; $attempt -lt 6; $attempt++) {
    try {
        Start-Service -Name $service -ErrorAction Stop
        break
    } catch {
        Start-Sleep -Seconds 2
    }
}
$svc = Get-Service -Name $service -ErrorAction SilentlyContinue
if (-not $svc -or $svc.Status -ne 'Running') {
    Write-Error 'FileUpdateService failed to start'
    exit 3
}
