$ErrorActionPreference = 'SilentlyContinue'

$service = 'FileUpdateService'

Stop-Service -Name $service -Force

Start-Sleep -Milliseconds 500

& sc.exe delete $service | Out-Null



# 单根目录卸载：删除安装根目录下的数据，并清理旧版 ProgramData 残留。

$scriptDir = [IO.Path]::GetFullPath($PSScriptRoot)
$installRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $scriptDir))

$dataDir = Join-Path $installRoot 'data'

if (Test-Path -LiteralPath $dataDir) {

    Remove-Item -LiteralPath $dataDir -Recurse -Force

}

# 删除本项目自签名根证书，避免卸载后继续信任。
$certificateThumbprint = '61901A0CA21455F60A7A188EEC1E9AB0757788D5'
& certutil.exe -delstore Root $certificateThumbprint | Out-Null
& certutil.exe -delstore TrustedPublisher $certificateThumbprint | Out-Null

foreach ($legacy in @(

    (Join-Path $env:ProgramData 'FileUpdateService'),

    'D:\ProgramData\FileUpdateService'

)) {

    if (Test-Path -LiteralPath $legacy) {

        Remove-Item -LiteralPath $legacy -Recurse -Force

    }

}

exit 0

