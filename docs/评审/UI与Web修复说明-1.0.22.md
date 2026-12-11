# FileUpdate 1.0.22 UI / Web 修复说明

- 范围：Web 控制台（`src/main/web-server.js`、`src/web/*`）、桌面可访问性（`src/renderer/index.html`、`src/renderer/app.js`）、归档状态与 Unicode（`engine/src/archive.{h,cpp}`、`engine/src/pipeline.cpp`）。
- 不在本说明范围：更新面板、引擎安全（管道 ACL/数据目录权限）、安装/服务脚本；这些由其他修复项负责。
- 未修改版本号，未提交/打标签/发布。

## 1. P1-1 Web 下载 ZIP 非 ASCII 文件名双重编码

### 根因（已定位）

不是 7-Zip 的 `a -tzip` 单独造成，而是两段叠加：

1. `src/main/web-server.js` 的 `Busboy` 未指定 `defParamCharset`。busboy 1.6 默认按 **latin1** 解码 multipart 的 `filename=`，浏览器发来的 UTF-8 字节被解释成 Latin-1：`中文 文件.txt` → `ä¸­æ–‡ æ–‡ä»¶.txt`。该乱码名被写入 `source/`，复制到 `output/` 后进入下载包。
2. 7-Zip 写 ZIP 时默认用本机 ANSI/OEM（中文 Windows 为 GBK）。当 ZIP 条目名无法用 GBK 表示（如上述 Latin-1 乱码字符）时，7-Zip 回退为 UTF-8 并置 bit 11——所以报告看到“乱码 + UTF-8 标志位已置位”。

### 修复

- `Busboy({ ..., defParamCharset: 'utf8' })`：上传文件名按 UTF-8 解码。
- 生成下载包改用 `7z a -tzip -mx0 -y -mcu=on`：强制 ZIP 条目名 UTF-8 并置通用标志位 bit 11。
- 兼容旧版 7-Zip：若带 `-mcu=on` 失败（旧版不认识该开关会退出码 2），删除半成品后按原参数重试并记录警告，避免下载功能因归档工具版本不同而失效。

### 验证

`scripts/web-regression-1.0.22.js`（真实 WebServer + 假引擎复制文件 + 产品同款 7z.exe）：

- 上传 `dir/中文 文件.txt`、`emoji-😀.txt`、`space name .txt`、`dir/sub/中文.txt`；
- 下载 ZIP 后用自写中央目录解析器校验：名称原始字节 == UTF-8 字节、非 ASCII 条目 `flags & 0x800 != 0`、内容逐字节一致、无 `ä/æ` 双重编码；
- 重复下载两次 ZIP 内容稳定；`../../中文.txt` 仍被清洗到 `web-uploads/<id>/source` 内。

结果：5/5 通过（含健康检查、LAN 选择）。

## 2. P2-1 重打包归档内中文名 GBK / 无 UTF-8 标志

### 根因

`engine/src/archive.cpp` 的 `RepackArchive` 对 ZIP 使用 `7z a -tzip -mx0`。7-Zip 对 ZIP 默认按本机 ANSI/OEM 写名，中文 Windows 即 GBK 且不置 bit 11。7z 格式本身以 UTF-16 存名；RAR 7.x（RAR5）对非 ASCII 名默认写 UTF-8。

### 修复

- ZIP 重打包增加 `-mcu=on`；旧版 7-Zip 失败时自动回退原参数并记录警告（优先保证能出包）。
- RAR/7Z 不额外改参数：RAR5 已是 UTF-8、7z 是 UTF-16；由回归测试固定该行为。
- 新增 `ArchiveHeaderLooksValid()`（`archive.h/.cpp`）：按文件头识别有效 ZIP/RAR/7Z，为第 4 项提供“损坏源文件”判据。

### 验证

`scripts/test-archive-unicode-1.0.22.js`：

- 构造含 `中文.txt`、`带 空格.txt`、`emoji-😀.txt`、`sub/嵌套中文.txt` 的有效 ZIP/RAR/7Z，经引擎目录任务重打包；
- 重打包 ZIP：4 个条目名称字节均为 UTF-8、`flags=0x800`、内容一致；
- 重打包 RAR/7Z：用 7-Zip 解压后中文/空格/Emoji 名称与内容全部保持。

结果：4/4 通过（含第 4 项的状态语义用例）。

## 3. P2-2 lanUrl 选中 Tailscale 而非物理 LAN

### 根因

`publicIp()` 直接返回 `os.networkInterfaces()` 中第一个非回环 IPv4。本机枚举顺序为 Tailscale(100.127.32.59) 在前，物理以太网(192.168.5.117) 在后，于是 `lanUrl` 指向 Tailscale。

### 修复（`src/main/web-server.js`）

- 新增 `describeLanInterfaces()`/`pickLanAddresses()`：对每个非回环 IPv4 打分；
  - 私网优先：192.168/16 (+400) > 10/8 (+300) > 172.16/12 (+280)；
  - 物理网卡名（以太网/Ethernet/WLAN/Wi-Fi…）+40；
  - 虚拟网卡名（vEthernet/VMware/VirtualBox/WSL/Docker/TAP/VPN…）−150；
  - Tailscale/CGNAT `100.64.0.0/10` −500，APIPA 169.254 −800。
- `url` 与 `lanUrl` 使用得分最高的地址；`tailscaleUrl`、`tailscaleAddress` 单独暴露；`lanAddresses[]` 给出 `{name,address,kind: lan|virtual|tailscale}`。
- 若机器只有 Tailscale，仍回退 Tailscale 作为 `lanUrl`，不破坏远程访问；`localUrl` 始终 `127.0.0.1`。
- 以上新增字段只出现在带令牌的 `/api/state`（`web` 字段）；`/api/health` 不返回地址列表。

### 验证

- 本机实测：`lanUrl=http://192.168.5.117:<port>/`，`tailscaleUrl=http://100.127.32.59:<port>/`，`lanAddresses` 顺序为 以太网/虚拟交换机/Tailscale；从回环仍可访问。
- 回归脚本断言：物理网卡存在时 `lanUrl` 必须是物理 LAN，且对应 `kind!=='tailscale'`；仅有 Tailscale 时回退；`0.0.0.0` 时 health 仍有明文 HTTP 警告且不含 token。

## 4. P2-6 损坏 ZIP/RAR/7Z 状态语义

### 修复

- 引擎侧（`engine/src/pipeline.cpp`）：归档任务失败且 `ArchiveResult.invalid_source`（文件头无效）时，改为 `AddSkipped() + AddWarning()`，不再 `AddFailed()`；与损坏 xlsx 的处理一致，任务最终由引擎汇总为 `completed_with_warnings`，消息为“完成，但有 N 个损坏文件被跳过”。
- 有效文件头但数据损坏（如截断 ZIP）仍计 `failed`；任务终态由 `engine/src/engine.cpp`（由引擎修复项负责）改为 `completed_with_warnings`，消息保留“N 个文件失败”。
- 头部校验在调用 7z 前完成，损坏源不会被 7z 反复尝试，也不会产生坏输出。

### 验证

`scripts/test-archive-unicode-1.0.22.js`：

- 文本冒充的 `corrupt.zip/.rar/.7z` + 正常文件：`completed_with_warnings`、`failed=0`、`skipped=3`、`warningCount=3`、无损坏输出、正常文件保留；
- 截断但文件头有效的 ZIP：`completed_with_warnings`、`failed>=1`、消息含“失败”。

结果：4/4 通过。

## 5. P2-5 设置控件缺少程序化标签

`src/renderer/index.html` 仅加属性，未改布局/文案：

- 9 个控件补 `aria-label` + `aria-describedby`（说明文字加 id）：
  `setFileWorkers`、`setArchiveWorkers`、`setInflight`、`setQueue`、`setRetry`、`setWatchDebounce`、`setMinFree`、`set7z`、`setRar`。
- 4 个纯图标按钮保留原 `title`，新增 `aria-label`：`btnMinimize`、`btnMaximize`、`btnClose`、`btnTheme`；其 `<svg>` 标记 `aria-hidden="true"`。
- 状态语义：`#engineChip`、`#toasts` 增加 `role="status" aria-live="polite"`。

静态校验：9/9 控件有 aria-label 且 describedby 目标存在；4/4 图标按钮 aria-label + title 均在；无重复 id。

## 6. P2-7 桌面 UI 空闲/多次 Web 任务后隐藏、冻结

- 根因方向：窗口隐藏到托盘/最小化后 Chromium 对渲染进程做后台节流/生命周期冻结，报告中的恢复手段是 `Page.setWebLifecycleState(active)`。
- 该修复点在 `src/main/main.js`（主进程窗口创建，属 main 修复项，不在本子任务文件范围）。已向协调方提交精确补丁位置：主窗口 `webPreferences.backgroundThrottling: false`（并可对 `webContents` 再显式设置）。
- 现状：`src/main/main.js` 已由 main 修复项加入 `backgroundThrottling: false`（见该文件第 761 行附近）。本子任务未做运行时托盘冻结复现（需安装版/长时运行），建议在四包复测中验证“隐藏→恢复→操作”冒烟。

## 7. P3-1 `/api/health` 公开元数据

### 决策

健康检查保持无令牌可访问（桌面端 `probeServiceWeb`、服务管理器/更新器用它探测存活），但只返回最小字段：

```json
{
  "ok": true,
  "app": "FileUpdate Web",
  "version": "1.0.22",
  "running": true,
  "info": { "bind": "0.0.0.0", "port": 980, "lanExposed": true, "warning": "...", "startedAt": 1796882289291 }
}
```

移除：`token`、`tokenRequired`、`auth`（`auth.mode`/header/ticket TTL/端点）、`allowPathJobs`、`maxUploadMb`、`lanUrl`/`url`、`lanAddresses`、`ticketTtlSeconds`。

- `/api/state`（需令牌）继续返回完整 `web` 信息，包括 `lanUrl`、`tailscaleUrl`、`lanAddresses`、`allowPathJobs`、`maxUploadMb`、`auth` 等，供页面与运维脚本使用。
- 页面 `loadInitial()` 仍先读 `health.info` 展示 0.0.0.0 明文警告与版本，随后用 `/api/state` 补全；`main.js` 的探测只依赖 `health.ok` 与 `info.startedAt`，兼容。
- 白盒用例 `test/white-box-1.0.22/web-security-test.js` 已同步为“最小字段 + 不得出现 token/tokenRequired/auth/...”。

## 8. P2-3 `--inplace` 第二实例 58s / “C++ 引擎未初始化”

- 定位：`--inplace` 由资源管理器启动第二个进程时，若单实例锁未能转发给已运行实例，该进程会走完整启动流程；`createWindow()/bindIpc()` 先于 `startEngine()` 执行，渲染进程加载后立即调用 `engine:rpc`，此时 `engine` 仍为 `null`，于是抛“C++ 引擎未初始化”（报告中出现两次），`--inplace` 隐藏窗口 + 等待引擎就绪叠加导致进程长时间不退出。
- 该修复点同样在 `src/main/main.js`（main 修复项）。当前该文件已加入 `waitForEngineReady()`，`engine:rpc` 改为等待引擎就绪并带超时；`backgroundThrottling: false` 也降低“第一实例冻结导致第二实例无法转发”的概率。
- 建议复测：干净会话、已运行桌面实例时执行右键 `--inplace`，确认进程在任务完成后退出、stdout/stderr 无“未初始化”、源文件哈希不变。

## 变更文件

| 文件 | 变更 |
|---|---|
| `src/main/web-server.js` | busboy UTF-8；下载 ZIP `-mcu=on` + 旧版回退；LAN 地址评分/`tailscaleUrl`/`lanAddresses`；health 最小化 |
| `src/renderer/index.html` | 9 控件 aria-label/aria-describedby；4 图标按钮 aria-label；状态 role/aria-live |
| `engine/src/archive.h` | `ArchiveResult.invalid_source`；`ArchiveHeaderLooksValid()` 声明 |
| `engine/src/archive.cpp` | 文件头校验；ZIP 重打包 `-mcu=on` + 回退 |
| `engine/src/pipeline.cpp` | 损坏归档 skip+warning（不改 failed） |
| `test/white-box-1.0.22/web-security-test.js` | health 断言同步为最小公开字段 |
| `scripts/web-regression-1.0.22.js` | 新增：health/ZIP 名称与内容/LAN 选择回归 |
| `scripts/test-archive-unicode-1.0.22.js` | 新增：损坏归档状态 + ZIP/RAR/7Z Unicode 重打包回归 |

## 测试与结果（2026-12-10）

```text
node --check src/main/web-server.js                         OK
node --check scripts/web-regression-1.0.22.js               OK
node --check scripts/test-archive-unicode-1.0.22.js         OK
node -r test/white-box-1.0.22/electron-stub.js test/white-box-1.0.22/web-security-test.js
  -> web-server tests: 20/20 passed
node scripts/web-regression-1.0.22.js
  -> web regression 1.0.22: 5/5 passed
FU_ENGINE_PATH=<重新编译的 FileUpdateCore.exe> node scripts/test-archive-unicode-1.0.22.js
  -> archive status/unicode 1.0.22: 4/4 passed
```

C++ 改动用 MSVC 14.52（/std:c++20 /W4 /permissive-）编译通过，并以完整源码重新链接 FileUpdateCore 做上述引擎回归（未覆盖正式构建脚本的 /GL/LTCG，正式发布仍需跑 `scripts/build-engine.ps1`）。

## 剩余风险 / 待复测

1. 旧版 7-Zip 不支持 `-mcu=on` 时回退为 GBK 名称（功能可用，跨 locale 仍可能乱码）；安装包内置 7-Zip 26.02 无此问题。
2. `ArchiveHeaderLooksValid()` 按“文件头”判定：带自解压前缀（如 MZ…）或非标准头但可被 7z 识别的 ZIP 会被判为损坏并跳过；与 README“文件头损坏→跳过+警告”的既有语义一致，但如需支持 SFX ZIP 需放宽。
3. 截断但文件头有效的归档仍计 `failed`（终态 `completed_with_warnings` 依赖 `engine.cpp` 修复项，已由该修复项完成）；若后续要求 failed 也计入 warningCount，需要再统一计数口径。
4. `lanUrl` 依赖网卡名启发式；非中英文系统网卡名或企业 VPN 命名可能影响排序，但 Tailscale 始终有独立 `tailscaleUrl`，且 `lanAddresses` 可人工选择。
5. `/api/health` 字段删减属于契约变更：仓库内消费者（`main.js` 探测、Web 页面、`scripts/test-web.js/stress-web.js/run-regression.js`）只依赖 `ok/version/info.startedAt`，已核对；外部脚本若读取 `tokenRequired/allowPathJobs` 需改用 `/api/state`。
6. 可访问性仅做静态校验，未在 NVDA/讲述人下实测；设置项动态值（range output）未额外加 `aria-valuetext`。
7. 桌面冻结与 `--inplace` 的最终修复在 `main.js`（main 修复项），需在安装版四包 + 长时空闲复测；本子任务未运行托盘恢复冒烟。
