'use strict';

const { execFile, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SERVICE_NAME = 'FileUpdateService';

function run(file, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout }, (error, stdout, stderr) => {
      resolve({ error, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

class ServiceManager {
  constructor({ app, root }) {
    this.app = app;
    this.root = root;
    this.name = SERVICE_NAME;
  }

  serviceExePath() {
    if (this.app.isPackaged) {
      return path.join(process.resourcesPath, 'engine', 'service', 'javaw.exe');
    }
    return path.join(this.root, 'engine', 'build', 'service', 'javaw.exe');
  }

  async status() {
    const result = await run('sc.exe', ['query', this.name]);
    const output = `${result.stdout}\n${result.stderr}`;
    const installed = result.error === null && /SERVICE_NAME|服务名/i.test(output);
    const running = installed && /RUNNING|正在运行/i.test(output);
    return {
      installed,
      running,
      state: running ? 'running' : installed ? 'stopped' : 'not-installed',
      path: this.serviceExePath(),
      pipe: '\\\\.\\pipe\\FileUpdateControl',
    };
  }

  async install() {
    if (!fs.existsSync(this.serviceExePath())) {
      throw new Error(`服务程序不存在：${this.serviceExePath()}`);
    }
    const script = `
$ErrorActionPreference = 'Stop'
$name = '${this.name}'
$exe = '${this.escape(this.serviceExePath())}'
$dataDir = Join-Path $env:ProgramData 'FileUpdateService'
$configPath = Join-Path $dataDir 'config.json'
$documents = [Environment]::GetFolderPath('MyDocuments')
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
if (-not (Test-Path -LiteralPath $configPath)) {
    @{ webEnabled = $true; webBind = '127.0.0.1'; webPort = 980; autoStartWatch = $true; sourceDir = (Join-Path $documents 'FileUpdate\Source'); outputDir = (Join-Path $documents 'FileUpdate\Output') } | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding UTF8
}
try { Stop-Service -Name $name -Force -ErrorAction SilentlyContinue } catch {}
try { & sc.exe delete $name | Out-Null } catch {}
Start-Sleep -Milliseconds 500
$bin = '"' + $exe + '"'
& sc.exe create $name binPath= $bin start= auto DisplayName= "FileUpdate 文件下载服务" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "sc create failed: $LASTEXITCODE" }
& sc.exe description $name "FileUpdate C++ 文件下载与目录监控服务（SCM 自动重启守护）" | Out-Null
& sc.exe failure $name reset= 86400 actions= restart/5000/restart/10000/restart/30000 | Out-Null
if ($LASTEXITCODE -ne 0) { throw "sc failure failed: $LASTEXITCODE" }
Start-Service -Name $name
`;
    return this.runElevated(script, '安装服务');
  }

  async installPortable() {
    // 便携版运行目录是临时解包目录，不能直接作为服务路径。
    // 先把完整应用复制到固定的 ProgramData 目录，再从那里注册服务。
    const sourceRoot = path.dirname(process.resourcesPath);
    const targetRoot = path.join(process.env.ProgramData || 'C:\\ProgramData', 'FileUpdatePortable');
    const script = `
$ErrorActionPreference = 'Stop'
$name = '${this.name}'
$src = '${this.escape(sourceRoot)}'
$dst = '${this.escape(targetRoot)}'
New-Item -ItemType Directory -Force -Path $dst | Out-Null
& robocopy $src $dst /E /NFL /NDL /NJH /NJS /XD FileUpdate-Data | Out-Null
if ($LASTEXITCODE -ge 8) { throw "复制便携版文件失败：$LASTEXITCODE" }
$exe = Join-Path $dst 'resources\\engine\\service\\javaw.exe'
if (-not (Test-Path -LiteralPath $exe)) { throw "服务程序不存在：$exe" }
$dataDir = Join-Path $env:ProgramData 'FileUpdateService'
$configPath = Join-Path $dataDir 'config.json'
$documents = [Environment]::GetFolderPath('MyDocuments')
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
if (-not (Test-Path -LiteralPath $configPath)) {
    @{ webEnabled = $true; webBind = '127.0.0.1'; webPort = 980; autoStartWatch = $true; sourceDir = (Join-Path $documents 'FileUpdate\\Source'); outputDir = (Join-Path $documents 'FileUpdate\\Output') } | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding UTF8
}
try { Stop-Service -Name $name -Force -ErrorAction SilentlyContinue } catch {}
try { & sc.exe delete $name | Out-Null } catch {}
Start-Sleep -Milliseconds 500
$bin = '"' + $exe + '"'
& sc.exe create $name binPath= $bin start= auto DisplayName= "FileUpdate 文件下载服务" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "sc create failed: $LASTEXITCODE" }
& sc.exe description $name "FileUpdate C++ 文件下载与目录监控服务（便携版安装）" | Out-Null
& sc.exe failure $name reset= 86400 actions= restart/5000/restart/10000/restart/30000 | Out-Null
Start-Service -Name $name
`;
    return this.runElevated(script, '安装便携版服务');
  }

  async uninstall() {
    const script = `
$ErrorActionPreference = 'Stop'
$name = '${this.name}'
try { Stop-Service -Name $name -Force -ErrorAction SilentlyContinue } catch {}
Start-Sleep -Milliseconds 500
& sc.exe delete $name | Out-Null
if ($LASTEXITCODE -ne 0) { throw "sc delete failed: $LASTEXITCODE" }
`;
    return this.runElevated(script, '卸载服务');
  }

  async start() {
    const script = `
$ErrorActionPreference = 'Stop'
Start-Service -Name '${this.name}'
`;
    return this.runElevated(script, '启动服务');
  }

  async stop() {
    const script = `
$ErrorActionPreference = 'Stop'
Stop-Service -Name '${this.name}' -Force
`;
    return this.runElevated(script, '停止服务');
  }

  async changeDataDir(target) {
    if (!target || !path.isAbsolute(target)) throw new Error('请选择绝对路径');
    const script = `
$ErrorActionPreference = 'Stop'
$name = '${this.name}'
$target = '${this.escape(target)}'
$fixed = Join-Path $env:ProgramData 'FileUpdateService'
$locator = Join-Path $fixed 'data-location.txt'
$current = $fixed
if (Test-Path -LiteralPath $locator) {
    $saved = (Get-Content -LiteralPath $locator -Raw -ErrorAction SilentlyContinue)
    if ($saved) {
        $saved = $saved.Trim()
        if ([IO.Path]::IsPathRooted($saved)) { $current = $saved }
    }
}
New-Item -ItemType Directory -Force -Path $target | Out-Null
Stop-Service -Name $name -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 800
foreach ($nameItem in @('config.json', 'history.json', 'logs', 'resume')) {
    $from = Join-Path $current $nameItem
    $to = Join-Path $target $nameItem
    if ((Test-Path -LiteralPath $from) -and -not (Test-Path -LiteralPath $to)) {
        Copy-Item -LiteralPath $from -Destination $to -Recurse -Force
    }
}
if ($target.TrimEnd('\\') -ieq $fixed.TrimEnd('\\')) {
    Remove-Item -LiteralPath $locator -Force -ErrorAction SilentlyContinue
} else {
    Set-Content -LiteralPath $locator -Value $target -Encoding UTF8
}
& icacls $target /grant '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' /T /C | Out-Null
Start-Service -Name $name
`;
    return this.runElevated(script, '更改服务数据目录');
  }

  isAdmin() {
    return new Promise((resolve) => {
      execFile('net.exe', ['session'], { windowsHide: true }, (error) => resolve(!error));
    });
  }

  escape(value) {
    return String(value).replace(/'/g, "''");
  }

  async runElevated(script, action) {
    const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const temp = path.join(os.tmpdir(), `fileupdate-service-${stamp}.ps1`);
    const marker = path.join(os.tmpdir(), `fileupdate-service-${stamp}.ok`);
    const fullScript = `${script}\nSet-Content -LiteralPath '${this.escape(marker)}' -Value 'ok' -Encoding ASCII\n`;
    // Windows PowerShell 5.1 需要 BOM 才能正确识别中文路径与描述。
    fs.writeFileSync(temp, `\uFEFF${fullScript}`, 'utf8');
    let result;
    if (await this.isAdmin()) {
      result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', temp], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 120000,
      });
    } else {
      const args = [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-Command',
        `Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','${this.escape(temp)}')`,
      ];
      result = spawnSync('powershell.exe', args, {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 120000,
      });
    }
    const completed = fs.existsSync(marker);
    try { fs.unlinkSync(temp); } catch { /* ignore */ }
    try { fs.unlinkSync(marker); } catch { /* ignore */ }
    if (result.error || result.status !== 0 || !completed) {
      const detail = (result.stderr || result.stdout || result.error || '').trim();
      throw new Error(`${action}失败${detail ? `：${detail}` : '，可能已取消管理员授权或服务命令执行失败'}`);
    }
    return { ok: true };
  }
}

module.exports = { ServiceManager };
