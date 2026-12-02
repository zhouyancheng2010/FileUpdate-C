# FileUpdate

Windows 批量文件下载/明文副本工具。桌面界面使用 **Electron**，目录扫描、文件读写、压缩包处理、断点续跑和实时监控全部由原生 **C++20** 引擎完成。

> 本项目是 `FileUpdate-optimized` 的 C++ 重写版本，不修改原优化版目录。
>
> 安装包**不包含 JRE，也不启动 Java**。发布文件名为 `java.exe` / `javaw.exe`，这是为了匹配当前绿盾驱动的进程名规则；它们都是 MSVC 编译的纯 C++ 程序。

---

## 功能

| 模式 | 说明 |
|---|---|
| 文件监控 | 监听接收目录，新文件完成后自动生成明文副本；支持初始扫描、溢出补扫、断点续跑 |
| 目录下载 | 流式扫描大目录，按原相对结构输出；保留空文件、空目录、中文/长路径 |
| 压缩包 | ZIP / RAR / 7Z 解压 → 逐文件处理 → 不压缩重打包 → 原子替换；支持嵌套压缩包 |
| 原地下载 | 默认原地替换文件或目录；页面可切换安全副本；同目录临时文件 + 原子改名 |
| Web 控制台 | 默认开启；支持服务器路径任务、上传、下载、SSE 实时进度；服务模式下关闭桌面端仍可访问 |
| Windows 服务 | `javaw.exe` 作为 SCM 服务宿主，命名管道供桌面端/Web 宿主连接；失败自动重启 |
| 桌面端生命周期 | 默认关闭窗口隐藏到托盘，托盘菜单“退出”才销毁进程和图标；监控/Web 由服务继续承载 |
| 右键菜单 | 默认右键目录/文件就地覆盖为明文，不可撤销；设置中可切换为安全副本；只注册本项目 `FileUpdate` 项，不改 Java/旧版菜单 |
| 任务历史/日志 | 最近任务、滚动日志、失败/跳过/警告明细 |

---

## 架构

```text
Electron 主进程
  · 窗口 / 托盘 / 右键菜单 / 文件选择
  · WebServer（HTTP + SSE，仅传输与调度）
  · EngineClient：命名管道或 stdin/stdout JSON Lines
        │
        ├─ 服务模式：\\.\pipe\FileUpdateControl
        │     └─ javaw.exe（C++ Engine + SCM 服务）
        │           └─ FileUpdate.exe --web-only（Web 宿主）
        │
        └─ 本地模式：java.exe（C++ Engine 子进程）
              │
              ▼
        C++20 引擎
          · 流式扫描
          · 有界队列 + 在途字节窗口
          · 文件/压缩包线程池
          · 透明读取 → 临时文件 → 原子替换
          · 断点索引
          · 监控与补扫
```

关键点：

- C++ 引擎是唯一文件处理者。
- Web 只负责 HTTP/SSE 和调度。
- 服务模式关闭桌面窗口后，服务和 Web 继续运行。
- 本地模式关闭桌面端后，本地引擎和 Web 停止。

---

## 构建环境

- Windows 10/11 x64
- Node.js 20+（当前开发机 Node 26）
- Visual Studio 2022 Build Tools，勾选“使用 C++ 的桌面开发”
- 不需要 CMake、全局 7-Zip、Java/JRE

```powershell
cd "I:\安装包\FileUpdate\FileUpdate（C++）"
npm install
npm run build:engine
npm run dev
```

`build-engine.ps1` 会调用 `vcvars64.bat`，用 MSVC 生成：

```text
engine\build\java.exe
engine\build\service\javaw.exe
```

### 打包安装包

```powershell
npm run build:win
```

一次打包会同步生成安装版和便携版，版本号完全一致：

```text
dist\FileUpdate-Setup-1.0.20-x64.exe
dist\FileUpdate-Portable-1.0.20.exe
dist\win-unpacked\FileUpdate.exe
```

### 安装版

安装版是 **per-machine NSIS**，需要管理员权限/UAC。安装时会自动：

1. 安装应用到用户选择的目录
2. 创建桌面/开始菜单快捷方式
3. 注册本项目右键菜单
4. 安装并启动 `FileUpdateService`（Automatic）
5. 服务启动 Web 宿主，桌面端关闭后浏览器仍可访问

用户不需要再手动安装服务。

### 便携版

便携版是单个 exe，默认不写安装目录、不安装服务，但支持完整的本地功能：

- 默认直接启动本地 C++ 引擎
- 数据保存在便携版 exe 同目录的 `FileUpdate-Data`
- 首次运行自动注册当前用户右键菜单
- 关闭桌面端默认隐藏到托盘，Web 继续可用
- 托盘“退出”后本地引擎停止
- 目录必须可写
- 适合临时机器、U 盘、免安装场景

#### 便携版本地引擎

启动逻辑：

```text
便携版启动
  ↓
检测 PORTABLE_EXECUTABLE_DIR
  ↓
没有便携版服务标记
  ↓
localOnly = true
  ↓
启动 resources\engine\java.exe
  ↓
stdio / JSON Lines 连接 C++ 引擎
```

本地引擎数据目录：

```text
<便携版 exe 同目录>\FileUpdate-Data
```

这条路径不依赖本机是否安装过 `FileUpdateService`。  
即使本机服务停止，便携版仍然可以用本地引擎正常工作。

#### 便携版右键菜单

便携版首次运行自动写入当前用户注册表：

```text
HKCU\Software\Classes\*\shell\FileUpdatePortable
HKCU\Software\Classes\Directory\shell\FileUpdatePortable
```

菜单名：

```text
FileUpdate Portable
```

命令：

```text
"<便携版 exe>" --inplace "%1"
```

这样可以和安装版的 `FileUpdate` 菜单并存，不会互相覆盖。  
移动便携版后，再次运行会更新菜单路径。

#### 便携版 Windows 服务

便携版不能把临时解压目录直接注册成服务，因此提供一键安装：

```text
设置 → 服务 → 安装并启动服务
```

流程：

1. 请求管理员权限/UAC
2. 复制完整应用到固定目录：

```text
C:\ProgramData\FileUpdatePortable
```

3. 从固定目录注册 `FileUpdateService`
4. 生成服务配置
5. 启动服务
6. 写入标记：

```text
FileUpdate-Data\portable-service.txt
```

7. 重启引擎，之后便携版改为连接：

```text
\\.\pipe\FileUpdateControl
```

安装服务后：

- 服务为 Automatic
- 服务常驻
- 服务启动 `FileUpdate.exe --web-only`
- 关闭桌面端后 Web 仍可访问
- 便携版下次启动优先使用服务

服务不是默认自动安装，因为服务必须写入系统目录、注册 SCM 并要求管理员权限。  
如果需要完全免安装，就不要点“安装服务”；如果需要后台常驻，再一键安装。

#### 便携版与安装版的差别

| 功能 | 安装版 | 便携版 |
|---|---|---|
| C++ 引擎 | 服务或本地 | 默认本地 |
| 右键菜单 | 安装时创建 | 首次运行创建 |
| Windows 服务 | 安装时自动 | 一键安装 |
| 服务自启动 | 是 | 安装服务后是 |
| 数据目录 | 安装目录/ProgramData | exe 同目录 `FileUpdate-Data` |
| 关闭 UI 后 Web | 服务常驻 | 托盘常驻；装服务后常驻 |
| 卸载 | 安装包卸载 | 删除 exe、数据和可选服务 |

同一个版本的两份产物：

```text
安装版：FileUpdate-Setup-<version>-x64.exe
便携版：FileUpdate-Portable-<version>.exe
```

### 代码签名

本项目使用自签名代码签名证书：

```text
CN=FileUpdate Self-Signed, O=FileUpdate, C=CN
Thumbprint: 61901A0CA21455F60A7A188EEC1E9AB0757788D5
```

证书文件存放在项目外：

```text
I:\安装包\FileUpdate\signing\FileUpdate-SelfSigned.pfx
I:\安装包\FileUpdate\signing\FileUpdate-SelfSigned.cer
```

`npm run build:win` 会在打包后自动执行：

```text
npm run sign:win
```

签名对象：

- `FileUpdate-Setup-*.exe`
- `FileUpdate-Portable-*.exe`
- `win-unpacked\FileUpdate.exe`
- 签名后删除失效的 `.blockmap`

自签名证书默认不被其他电脑信任。目标机需导入：

```text
FileUpdate-SelfSigned.cer
```

到“受信任的根证书颁发机构”，否则仍可能提示未知发布者。

### 发布新版本

不要只改安装包文件名。版本号会同时影响：

```text
package.json
package-lock.json
C++ 引擎版本
app.manifest
桌面端关于页/侧栏
Web 页脚和 /api/health
安装包文件名
```

现在每次正式打包会自动把 patch 版本号 +1：

```powershell
npm run build:win
```

也就是：

```text
1.0.1 → 1.0.2
1.0.2 → 1.0.3
```

`build:win` 会先执行 `version:bump`，自动更新：

```text
package.json
package-lock.json
engine/src/engine.cpp
engine/src/main.cpp
engine/src/app.manifest
src/renderer/app.js
src/renderer/index.html
src/web/index.html
README / SOP 中的安装包名
```

然后再编译引擎、清理旧安装包、打包。

如果本次要指定版本，不自动 +1：

```powershell
npm run version:set -- 1.1.0
npm run build:engine
npm run clean:release
npx electron-builder --win --config electron-builder.yml --publish never
```

产物：

```text
dist\FileUpdate-Setup-<当前版本>-x64.exe
dist\FileUpdate-Portable-<当前版本>.exe
```

当前示例：

```text
dist\FileUpdate-Setup-1.0.20-x64.exe
dist\FileUpdate-Portable-1.0.20.exe
```

发布到 GitHub Releases：

```text
tag: v1.0.3
assets:
  FileUpdate-Setup-1.0.20-x64.exe
  FileUpdate-Portable-1.0.20.exe
```

### 版本检查

当前实现只检查更新，不自动安装：

- 启动 7 秒后检查 GitHub 最新 Release
- “设置 → 关于 → 检查更新”手动检查
- 发现新版本只打开下载页面
- 不自动下载、不自动覆盖安装、不静默重启服务

检查地址：

```text
https://api.github.com/repos/zhouyancheng2010/FileUpdate-C/releases/latest
```

因此发布新版本时，GitHub Release 的 `tag_name` 必须写成：

```text
v1.0.1
```

用户当前版本来自 `app.getVersion()`，所以关于页、侧栏和 Web 页脚会显示实际安装版本，而不是写死的旧数字。

---

## 安装后默认行为

```text
服务：FileUpdateService，Automatic，LocalSystem
Web：开启，127.0.0.1:980
自动监控：开启
源目录：C:\Users\<用户>\Documents\FileUpdate\Source
输出目录：C:\Users\<用户>\Documents\FileUpdate\Output
```

检查：

```powershell
sc query FileUpdateService
Invoke-RestMethod http://127.0.0.1:980/api/health
```

服务、Web、数据目录、升级卸载详见：

- [部署与运维](docs/部署与运维.md)
- [零基础 SOP](docs/零基础SOP.md)

---

## 数据目录

### 本地模式

```text
%APPDATA%\FileUpdate\
  config.json
  history.json
  logs\
  resume\
```

### 服务模式

```text
C:\ProgramData\FileUpdateService\
  config.json
  history.json
  logs\
  resume\
  data-location.txt   （可选，自定义数据目录）
```

桌面端支持更改本地/服务数据目录：

```text
设置 → 高级与诊断 → 数据目录 → 更改目录
```

服务目录修改需要 UAC，并会停止/重启服务。

源/输出目录在：

```text
文件监控 → 接收目录 / 下载输出 → 保存为默认目录
```

保存后会记忆，服务重启/开机继续生效；Web 路径输入也保存在浏览器 localStorage。

---

## 性能

187GB 真实目录压测结果：

```text
源：F:\XXX
文件：141,661
总量：187.71 GB
耗时：89 分钟
平均：35.9 MB/s
完成：111,447
续跑跳过：约 29,955
失败：8
```

优化后比早期版本（约 12–13 MB/s）提升约 2.8 倍。

主要优化：

- staging 从 C 盘 Temp 移到输出盘根目录 `I:\.fileupdate-staging`，避免跨盘
- 文件头校验从 1MB 降到 64KB
- 7z 去掉 `-mmt=off`
- `archiveWorkers` 从 2 调到 4

> 500GB 未做完整端到端实测，不能宣称已验证。设计目标和大目录建议见 [性能与验证](docs/性能与验证.md)。

---

## 损坏文件与警告

源文件头损坏（例如 xlsx 头部不是 `PK`）时：

```text
跳过，不生成输出
失败数不变
skipped +1
记录 warning：完整路径、原因、head、size
任务状态 completed_with_warnings
```

全零、绿盾未返回明文、写失败、磁盘不足、RAR 重打包失败仍然算失败。

损坏文件不会静默复制成“成功”。桌面端“运行日志”页可查看路径、打开位置、复制路径。

---

## 测试

```powershell
node scripts/test-engine.js
node scripts/test-rar.js

sc stop FileUpdateService
node scripts/test-service.js

$env:FU_ENGINE_PATH=(Resolve-Path 'engine\build\java.exe').Path
$env:FU_TRUSTED_READER='0'
$env:FU_REAL_SOURCE='I:\桌面\Source_File'
node scripts/test-real.js
```

Web：

```powershell
$env:FU_WEB_TOKEN='<服务配置 webToken>'
node scripts/test-web.js
```

测试数据位于 `test/`，可删除。

---

## 已知问题

1. **RAR 重新打包失败**：样本 `8458A烟嘴保护套硅胶开模2021.10.6.rar`，源文件正常，`Rar.exe a ... *` 调用返回“没有文件”。修复中。
2. **损坏源文件**：跳过并警告，不生成输出。
3. **500GB 未实测**：187GB 已完成。
4. **未代码签名**：SmartScreen 可能提示未知发布者。
5. **进程名伪装合规**：`java.exe`/`javaw.exe` 用于匹配绿盾进程名规则，不是绿盾官方接口，企业分发前确认合规。

---

## 文档

| 文档 | 内容 |
|---|---|
| [零基础 SOP](docs/零基础SOP.md) | 从零安装工具、编译、运行、打包、服务、排错 |
| [部署与运维](docs/部署与运维.md) | 安装、服务、Web、数据目录、升级卸载、故障 |
| [性能与验证](docs/性能与验证.md) | 流水线、参数、445/187GB 验证、RAR 问题、500GB 建议 |

`docs/` 只存在于源码仓库，不会打进安装包。

---

## 目录结构

```text
engine/
  src/                 C++ 源码
  tools/               7-Zip / RAR
  build/               编译产物（git 忽略）
src/
  main/                Electron 主进程、EngineClient、WebServer
  renderer/            桌面 UI
  web/                 Web 控制台
scripts/               构建、测试、压测脚本
build/                 NSIS 脚本、服务安装/卸载脚本
docs/                  文档
electron-builder.yml
package.json
```

---

## 许可证

- 本项目代码：MIT（见 `LICENSE`）
- 7-Zip：LGPL / unRAR 限制，见 `engine/tools/7-Zip-License.txt`
- RAR 命令行：WinRAR 授权，见 `engine/tools/WinRAR-License.txt`
- Electron/Electron Builder/npm 依赖遵循各自许可证
