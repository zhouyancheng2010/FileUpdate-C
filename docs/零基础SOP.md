# 从零开始构建 FileUpdate

> 面向零基础读者：从安装工具、编译 C++、启动 Electron，到做安装包、Windows 服务、Web 端和真实文件验证，一步一步完成。
>
> 本文对应项目：`I:\安装包\FileUpdate\FileUpdate（C++）`
>
> 部署运维见 [部署与运维.md](部署与运维.md)；性能、445/187GB 验证和已知问题见 [性能与验证.md](性能与验证.md)。

---

## 1. 这个应用到底是什么

FileUpdate 是一个 Windows 文件批量下载/明文副本工具：

- 界面：Electron（HTML/CSS/JavaScript）
- 核心：C++20 原生引擎
- 通信：JSON Lines（stdin/stdout）或 Windows 命名管道
- 后台：Windows 服务 `FileUpdateService`
- 浏览器端：服务启动的 `FileUpdate.exe --web-only` 常驻 Web 宿主
- 打包：electron-builder + NSIS

最终用户只需要双击安装包，不需要 Java、不需要 Node、不需要 7-Zip/WinRAR。

> 注意：发布文件名是 `java.exe` / `javaw.exe`，但它们都是 C++ 程序，不是 Java，也不加载 JRE。原因见第 5 节。

---

## 2. 先理解三个角色

### 2.1 Electron 桌面端

负责：

- 窗口、导航、表单
- 选择目录
- 显示任务进度和日志
- 右键菜单
- 通过 IPC 调用主进程
- 主进程通过管道/stdio 调用 C++ 引擎

它本身**不读业务文件**，只负责界面和调度。

### 2.2 C++ 引擎

负责：

- 目录扫描
- 文件读取/写入
- 内容校验
- 压缩包解压/重打包
- 断点续跑
- 文件监控
- 任务历史与日志
- 以命名管道服务桌面端/Web 宿主

### 2.3 Windows 服务

服务是引擎的“常驻宿主”：

```text
FileUpdateService
  └─ resources\engine\service\javaw.exe
       ├─ C++ Engine
       ├─ \\.\pipe\FileUpdateControl
       └─ FileUpdate.exe --web-only
```

它让引擎不依赖桌面窗口：

- 开机启动
- 关掉界面继续监控
- 浏览器关掉界面仍可访问 Web
- SCM 崩溃自动重启

---

## 3. 零基础环境准备

### 3.1 操作系统

Windows 10/11 x64。

### 3.2 安装 Node.js

下载 Node.js 20 或 22 LTS，安装后打开 PowerShell：

```powershell
node -v
npm -v
```

能输出版本号即可。

### 3.3 安装 Visual Studio Build Tools

安装 **Visual Studio 2022 Build Tools**，勾选：

```text
使用 C++ 的桌面开发
```

必须包含：

- MSVC v143 x64
- Windows 10/11 SDK

不需要安装完整 Visual Studio，Build Tools 足够。

### 3.4 进入项目

```powershell
cd "I:\安装包\FileUpdate\FileUpdate（C++）"
```

### 3.5 安装依赖

```powershell
npm install
```

---

## 4. 项目结构

```text
engine/
  src/                 C++ 源码
    main.cpp           本地引擎入口
    service_main.cpp   Windows 服务入口
    service_pipe.cpp   命名管道
    engine.cpp         命令分发、任务、历史、配置
    pipeline.cpp       扫描、队列、线程池、进度
    file_processor.cpp 文件读写、校验、原地替换
    archive.cpp        压缩包解压/重打包
    watch.cpp          目录监控
    resume_store.cpp   断点续跑
    config.cpp         配置
    util.cpp           Win32 工具
  tools/               7-Zip、RAR
  build/               编译产物
src/
  main/                Electron 主进程
    main.js
    engine-client.js
    service-manager.js
    web-server.js
    preload.js
  renderer/            桌面 UI
  progress/            右下角进度框
  web/                 浏览器控制台
scripts/
  build-engine.ps1
  test-engine.js
  test-rar.js
  test-service.js
  test-real.js
  test-web.js
build/
  installer.nsh        NSIS 自动装服务
  service-install.ps1
  service-uninstall.ps1
docs/
```

---

## 5. 最关键的原理：绿盾与 java.exe

### 5.1 现象

同样的文件：

- Java 的 `FileInputStream` 读到 `ISO-10303-21`
- C++ 的 `CreateFile/ReadFile` 读到 `887d1c...` 密文

C++ 改成 `std::ifstream` 也一样是密文。

### 5.2 原因

本机绿盾驱动 `LdMFilter.sys` 的默认规则里包含：

```text
java.exe
javaw.exe
tortoiseproc.exe
tortoisegitproc.exe
```

它不是信任某个 Java 服务，而是按**进程文件名**放行。

实验：

```text
同一个 C++ 程序，命名为 FileUpdateCore-test.exe → 0/3，密文
同一个 C++ 程序，命名为 java.exe            → 3/3，明文
```

同一个 JDK 的 `java.exe` 复制成 `notjava.exe` 后也变成密文。

### 5.3 所以项目的发布文件名

```text
resources\engine\java.exe          本地引擎
resources\engine\service\javaw.exe 服务宿主
```

这两个都是 C++。安装包不包含 JRE。

> 这是进程名伪装，不属于绿盾官方接口。企业分发前需要确认内部安全合规。

---

## 6. 第一次编译

### 6.1 只编译 C++

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-engine.ps1
```

产物：

```text
engine\build\java.exe
engine\build\service\javaw.exe
engine\build\FileUpdateCore.exe      （调试用旧名）
engine\build\FileUpdateService.exe  （服务调试用旧名）
```

脚本做了两件事：

1. 调用 `vcvars64.bat` 设置 MSVC 环境
2. 用 `cl.exe` 编译并复制为 `java.exe` / `javaw.exe`

### 6.2 启动桌面端

```powershell
npm run dev
```

或 VS Code 里选择：

```text
Electron: 启动桌面端（调试主进程）
```

> 默认启动配置不再带 `--devtools`；需要 DevTools 时选“带 DevTools”配置。

### 6.3 引擎编译很慢怎么办

`build-engine.ps1` 有增量判断：

- 如果两个 exe 都比源码新，直接跳过
- 只有源码/头文件/manifest 变化才重新编译

---

## 7. 引擎协议

本地模式使用 stdin/stdout，一行一个 JSON：

请求：

```json
{"id":1,"cmd":"get_state"}
```

响应：

```json
{"type":"response","id":1,"ok":true,"data":{}}
```

事件：

```json
{"type":"event","event":"job","data":{}}
```

服务模式使用命名管道：

```text
\\.\pipe\FileUpdateControl
```

协议完全相同，所以桌面端可以无缝切换本地/服务模式。

### 7.1 主要命令

| 命令 | 作用 |
|---|---|
| `get_state` | 引擎、配置、监控、历史、活动任务 |
| `get_config` | 读取配置 |
| `update_config` | 修改配置 |
| `start_job` | 目录/文件/原地任务 |
| `start_watch` | 启动监控 |
| `stop_watch` | 停止监控 |
| `scan_watch_now` | 立即补扫 |
| `cancel_job` | 取消任务 |
| `shutdown` | 关闭本地引擎 |

---

## 8. 一次目录下载的完整数据流

```text
用户选择源目录/输出目录
  ↓
renderer 通过 preload 调 IPC
  ↓
main.js 调 EngineClient.rpc('start_job')
  ↓
stdin 或命名管道发送 JSON
  ↓
C++ Engine::HandleStartJob
  ↓
TaskPipeline::Scan
  ↓
有界队列 + 文件工作线程
  ↓
ProcessFileCopy
  ↓
临时文件 → 内容校验 → MoveFileEx 原子替换
  ↓
进程事件 job/log/state
  ↓
renderer 更新进度/日志
```

### 8.1 为什么要临时文件

如果直接写目标文件，中途断电/取消会留下半个文件。

正确顺序：

1. 写同目录临时文件
2. 校验
3. `MoveFileEx(REPLACE_EXISTING)`
4. 失败则删除临时文件，保留原目标

### 8.2 为什么要有界队列

500GB 目录不能一次性把所有任务塞进内存。

引擎限制：

- 队列容量
- 在途字节窗口（默认 1GB）
- 文件线程数
- 压缩包线程数

---

## 9. 断点续跑

每个文件记录：

```text
路径 + 文件大小 + 修改时间
```

用 FNV-1a 64 位生成指纹，写入二进制 ResumeStore。

重跑时：

- 目标存在
- 指纹匹配
- 内容校验通过

则跳过。

注意：`resetResume` 会强制重新处理。

---

## 10. 压缩包处理

流程：

```text
ZIP/RAR/7Z
  ↓
解压到输出盘根目录的 .fileupdate-staging
  ↓
逐文件读取/校验/重写
  ↓
7z -mx0 或 Rar -m0 重新打包
  ↓
同盘原子改名到目标
  ↓
清理 staging
```

staging 位于输出盘根目录，例如：

```text
I:\.fileupdate-staging
```

不在桌面、源目录、输出业务子目录或 C 盘 Temp。这样既不会出现在用户业务目录里，又能与最终压缩包同盘改名，避免跨盘复制。

设计要点：

- 不二次压缩，只存储打包，速度优先
- 压缩包内文件也必须做内容校验
- 中转目录失败可恢复
- 空目录保留

---

## 11. 内容校验

`file_processor.cpp` 的 `ValidatePlaintextFile`：

| 类型 | 校验 |
|---|---|
| PDF | `%PDF` |
| DXF | `SECTion/HEADER` |
| STEP | `ISO-10303-21` |
| ZIP/Office | `PK` |
| OLE Office | OLE 头 |
| DWG | `AC` |
| 全零 | 拒绝 |

失败不会覆盖目标，也不会重试。

### 损坏源文件与“绿盾未返回明文”的区别

```text
文件头不符合格式（例如 xlsx 不是 PK）
  → 源文件可能损坏
  → 跳过，不生成输出
  → 记 warning + 完整路径
  → 任务状态 completed_with_warnings

全零 / 读取失败
  → 更像绿盾没有返回明文
  → 仍然算失败
```

损坏文件不会静默复制成“成功”；压缩包内部文件损坏仍让整个压缩包失败。

桌面端“运行日志 → 损坏源文件（已跳过）”可以查看路径、原因、文件头，并打开位置或复制路径。

---

## 12. Windows 服务

### 12.1 安装

安装包是 per-machine NSIS，自动执行：

```text
resources\engine\service\install-service.ps1
```

脚本：

1. 写服务配置
2. 删除旧服务
3. `New-Service` 创建 `javaw.exe`
4. 配置 `sc failure` 5/10/30 秒重启
5. 启动服务

### 12.2 服务启动流程

```text
SCM 启动 javaw.exe
  ↓
Read ServiceMain
  ↓
Engine.Initialize（加载 ProgramData 配置）
  ↓
PipeServer.Start
  ↓
StartAutomaticWatch
  ↓
StartWebHost（FileUpdate.exe --web-only）
  ↓
ReportStatus(RUNNING)
```

### 12.3 配置目录

```text
C:\ProgramData\FileUpdateService\config.json
C:\ProgramData\FileUpdateService\logs
```

桌面端 `%APPDATA%\FileUpdate` 与服务配置分离。

---

## 13. Web 模式

### 13.1 两种模式

本地模式：

- WebServer 运行在 Electron 主进程
- 关闭桌面应用，Web 停止

服务模式：

- 服务启动 `FileUpdate.exe --web-only`
- WebServer 运行在这个无界面进程
- 关闭桌面窗口，Web 继续

### 13.2 访问

默认：

```text
http://127.0.0.1:980/
```

首次启动会自动生成访问令牌。

需要局域网访问：

```text
设置 → Web 访问 → 监听地址 → 0.0.0.0
```

并保留 token。

### 13.3 路径记忆

- 桌面端监控路径：写入引擎配置 + 输入框 localStorage
- Web 路径任务：写入 localStorage，刷新后恢复
- 服务默认源/输出：ProgramData 配置
- 用户可在监控页面修改路径后点击“保存为默认目录”，监控会按新路径重启

---

## 14. 测试

### 14.1 引擎测试

```powershell
node scripts/test-engine.js
```

覆盖：

- 文本
- 中文文件名
- 嵌套目录
- ZIP
- 空文件
- 第二次运行跳过
- 原地文件
- 原地压缩包
- 监控初始扫描和新增文件

### 14.2 RAR 测试

```powershell
node scripts/test-rar.js
```

### 14.3 服务测试

先停止已安装服务，避免抢占同名管道：

```powershell
sc stop FileUpdateService
node scripts/test-service.js
```

### 14.4 真实文件

```powershell
$env:FU_ENGINE_PATH=(Resolve-Path 'engine\build\java.exe').Path
$env:FU_TRUSTED_READER='0'
$env:FU_REAL_SOURCE='I:\桌面\Source_File'
node scripts/test-real.js
```

### 14.5 Web

```powershell
$env:FU_WEB_TOKEN='<当前 token>'
node scripts/test-web.js
```

### 14.6 187GB 服务模式压测

```powershell
$env:FU_WEB_TOKEN=(Get-Content 'C:\ProgramData\FileUpdateService\config.json' -Raw | ConvertFrom-Json).webToken
$env:FU_STRESS_SOURCE='F:\XXX'
$env:FU_STRESS_OUTPUT='I:\FileUpdate-stress-service'
node scripts/stress-web.js
```

最近一次结果：

```text
141,661 个文件 / 187.71 GB
89 分钟
35.9 MB/s
5 个损坏 xlsx 跳过 + 警告
1 个 RAR 重打包失败
```

---

## 15. 打包安装包

```powershell
npm run build:win
```

产物：

```text
dist\FileUpdate-Setup-1.0.20-x64.exe
```

安装包会自动：

- 安装到用户选择目录
- 创建快捷方式
- 注册右键菜单
- 安装并启动 FileUpdateService

因为包含服务，安装需要管理员权限/UAC。

---

## 16. 代码阅读顺序

建议按这个顺序看：

1. `engine/src/main.cpp`：本地引擎如何接收协议
2. `engine/src/engine.cpp`：命令分发
3. `engine/src/pipeline.cpp`：队列和线程
4. `engine/src/file_processor.cpp`：文件读写/校验
5. `engine/src/archive.cpp`：压缩包
6. `engine/src/watch.cpp`：监控
7. `engine/src/service_main.cpp`：服务与 Web 子进程
8. `src/main/engine-client.js`：本地/服务连接
9. `src/main/main.js`：Electron 生命周期
10. `src/main/web-server.js`：HTTP/SSE/上传
11. `src/renderer/app.js`：界面状态
12. `build/installer.nsh`：自动服务

---

## 17. 500GB 设计

为了支持 500GB：

- 流式扫描，不把目录读入内存
- 有界队列
- 在途字节上限
- 断点续跑
- 输出目录必须与源目录不同盘（建议）
- 压缩包单独线程池
- 进度按字节和文件双维度

真实 500GB 基准需要至少 1TB 可用空间；测试前先确认：

```powershell
Get-PSDrive -PSProvider FileSystem
```

---

## 18. 常见问题

### 18.1 真实文件全部失败

检查：

- 引擎文件名是否为 `java.exe`
- 服务文件名是否为 `javaw.exe`
- 当前绿盾策略是否按进程名放行
- 日志中是否有“文件头不是...”

### 18.2 Web 显示未启用

检查：

- 服务是否运行
- `resources\engine\service\javaw.exe` 是否存在
- 980 端口是否被占用
- `FileUpdate.exe --web-only` 进程是否在运行
- `http://127.0.0.1:980/api/health` 是否返回 ok

### 18.3 关闭界面后 Web 停止

确认当前是服务模式，不是本地模式：

```text
设置 → 服务守护 → 服务状态：运行中
```

### 18.4 服务安装失败

- 用管理员身份运行安装包
- 确认服务路径存在
- 检查 `C:\ProgramData\FileUpdateService\logs`

### 18.5 编译时报 LNK1104

引擎 exe 正在运行，先关闭：

```powershell
Get-Process FileUpdateCore,java,javaw,FileUpdate -ErrorAction SilentlyContinue | Stop-Process -Force
```

---

## 19. 交付检查清单

- [ ] `npm run build:engine` 成功
- [ ] `node scripts/test-engine.js` 通过
- [ ] `node scripts/test-rar.js` 通过
- [ ] `node scripts/test-service.js` 通过
- [ ] 真实文件 445/445
- [ ] Web 健康检查 200
- [ ] 关闭 UI 后 Web 仍可访问
- [ ] 服务自动启动
- [ ] 监控默认启动
- [ ] 路径可修改、可保存、重启后仍生效
- [ ] 安装包可安装/卸载
- [ ] 无 Java/JRE 依赖
- [ ] 安装包 SHA-256 记录

---

## 20. 安全与合规

- `java.exe` 命名是进程名伪装，不是绿盾官方接口
- 企业分发前必须确认内部安全策略允许
- RAR 组件授权见 `engine/tools/WinRAR-License.txt`
- 未做代码签名，SmartScreen 可能提示未知发布者
- 服务以 LocalSystem 运行，需要最小权限评估

---

## 21. 结语

这个项目的核心不是“Electron 画界面”，而是：

1. 用有界流水线稳定处理大目录
2. 用原子替换保证不损坏文件
3. 用内容校验避免把密文当成功
4. 用服务 + 命名管道让后台和 UI 解耦
5. 用独立 Web 宿主让浏览器不依赖桌面窗口

把这五件事理解清楚，再回头看代码，就不会迷路。
