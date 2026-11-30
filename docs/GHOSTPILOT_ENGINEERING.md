# GhostPilot（灵驭）工程架构与技术说明文档

> **GhostPilot — Full-Permission, Zero-CDP Browser Control for AI Agents.**  
> 面向本地 AI Agent Harness 的全权限双引擎真机浏览器操控系统：以单个静态 Go MCP 可执行程序配合 Chrome MV3 扩展，在标准网页提供高吞吐 CDP（Turbo）操控，在强风控网站切换零 CDP（Stealth + Windows 硬件级拟人输入）隐形驱动，并开放完整浏览器原生能力与深层网页感知控制（19 个 MCP Tools + 4 个 Resources），使本地 Agent 拥有与人类用户一致的操作权限。

> [!NOTE]
> **工程标识说明**：产物与对外运行时标识已全面切换为 **GhostPilot**（[ghostpilot.exe](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/release/ghostpilot.exe)、[ghostpilot-extension.crx](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/release/ghostpilot-extension.crx)、[ghostpilot-extension.zip](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/release/ghostpilot-extension.zip)、Native Host `com.ghostpilot.bridge`、`MCPServerName = "ghostpilot"`、IPC 管道 `\\.\pipe\ghostpilot-bridge` / `ghostpilot-bridge.sock`）；Go 内部模块路径 `github.com/workbuddy/wb-bridge` 与内部兼容环境变量前缀 `WB_*` 保持向后兼容不变。

---

## 1. 核心定位与设计目标

| 维度 | GhostPilot 实现方案 |
| :--- | :--- |
| **最终交付形态** | **1 个零外部运行时依赖的可执行程序**（[release/ghostpilot.exe](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/release/ghostpilot.exe)）+ **1 个 Chrome MV3 浏览器扩展**（[release/ghostpilot-extension.crx](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/release/ghostpilot-extension.crx) / [release/extension](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/release/extension)） |
| **Agent 接入协议** | 原生支持 **MCP**（Model Context Protocol `2024-11-05`），同时提供 **Streamable HTTP**（`/mcp`）、**Legacy SSE**（`/sse` + `/messages`）与 **Stdio** 三种传输 |
| **双引擎自适应** | 按域名策略自动路由：**Turbo（CDP）**（常规站点高效率感知与后台焦点模拟） ↔ **Stealth（零 CDP + Win32 `SendInput`）**（强风控站点零 `chrome.debugger` 隐形操作） |
| **权限与运行边界** | **全权限开放模式**：移除内部熔断器、上传目录白名单、速率预算与高风险域阻断，默认输出原始未脱敏网页与网络数据，全部标签页免授权直连；仅保留 Chromium 引擎自身 C++ 硬边界（`chrome://` 等内部受限页，及可通过 `browser://capabilities` 诊断的 `file://`/无痕开关）与 Agent 按需主动发起的 `browser_handover` |

---

## 2. 总体系统架构

```mermaid
flowchart LR
    Agent["Agent Harness (IDE / CLI / SDK)"]
    MCP["ghostpilot.exe: MCP Server (HTTP 127.0.0.1:19222 / Stdio)"]
    Router["Policy Router (Zero-Delay Turbo / Stealth Routing)"]
    OSInput["OS Input Engine (Win32 SendInput / Bezier Mouse / Keyboard)"]
    IPC["Dual-Mode IPC (Windows Named Pipe / POSIX UDS)"]
    DataPlane["Local HTTP Data Plane (127.0.0.1:<ephemeral> /upload)"]
    NativeRelay["ghostpilot.exe (--native-host Relay)"]
    SW["Chrome MV3 Service Worker (CDP / Full Chrome APIs / Capabilities)"]
    StealthCS["Content Script (Isolated World Zero-CDP Shadow DOM & Diff)"]
    Browser["Real Chrome Windows & Tabs (Turbo CDP / Stealth OS Input)"]

    Agent <-->|"JSON-RPC 2.0 MCP (19 Tools)"| MCP
    MCP --> Router
    Router -->|"mode=stealth"| OSInput
    OSInput -->|"Hardware Mouse/Key Events"| Browser
    Router -->|"Actions / Resolve / Diff"| IPC
    IPC <-->|"4B Length + JSON Frame (<=1 MiB)"| NativeRelay
    NativeRelay <-->|"Chrome Native Messaging"| SW
    SW -->|"<=512 KiB Offload"| DataPlane
    SW -->|"mode=turbo (chrome.debugger)"| Browser
    SW <-->|"chrome.tabs.sendMessage"| StealthCS
    StealthCS <-->|"Zero-CDP Shadow/Overflow Read & Observer"| Browser
```

### 2.1 三种运行形态（单二进制自动适配）

入口逻辑位于 [packages/bridge/cmd/wb-bridge/main.go](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/cmd/wb-bridge/main.go)：

1. **交互式 HTTP/SSE MCP Server（双击或 `ghostpilot.exe serve`）**
   - 当无参数运行且检测到交互终端（`isInteractiveTerminal`）或传入 `serve`/`http`/`--http` 时启动。
   - 自动将自身写入当前用户级浏览器 Native Messaging 注册表（Chrome / Edge / Brave，无需管理员权限）。
   - 同时监听 `127.0.0.1:19222` 提供 Streamable HTTP（`/mcp`）、Legacy SSE（`/sse`）和 `/health`。
2. **Stdio MCP Server（`ghostpilot.exe` 管道启动或 `ghostpilot.exe stdio`）**
   - 当标准输入非交互式终端（被 Agent Harness 子进程拉起）时自动进入 Stdio JSON-RPC 模式。
3. **Chrome Native Messaging Relay（`--native-host` 或 `chrome-extension://...`）**
   - Chrome 拉起 Native Host 后，经由命名管道 `\\.\pipe\ghostpilot-bridge`（POSIX 为 Unix Socket `ghostpilot-bridge.sock`，可通过 `WB_BRIDGE_IPC` 覆盖）与主 MCP Server 建立双向帧中继；当多个终端同时运行主进程和 Stdio 进程时，先监听本地 IPC 管道的实例负责承接扩展连接。

---

## 3. 工程目录结构与模块清单

### 3.1 仓库顶层结构

```text
gemini-bot/
├── certs/                      # 固定扩展 ID 的 RSA-2048 私钥 (ghostpilot-extension.pem)
├── docs/                       # 工程说明与技术文档
├── packages/
│   ├── bridge/                 # Go 1.22+ 静态单二进制工程 (输出 ghostpilot.exe)
│   └── extension/              # TypeScript + Vite + CRXJS Chrome MV3 扩展工程
├── release/                    # scripts/build-release.ps1 生成的最终交付物目录
├── scripts/                    # 自动化构建与零依赖 CRX3 打包/验签脚本
└── tests/e2e/                  # Bridge / Extension / Tools 集成与端到端测试套件
```

### 3.2 `packages/bridge`（Go 后端桥接器，10 个包）

| 包路径 | 核心职责与关键实现 |
| :--- | :--- |
| [cmd/wb-bridge](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/cmd/wb-bridge/main.go) | 运行模式路由（`serve`/`stdio`/`--native-host`/`install`/`uninstall`/`handover-complete`）、优雅退出与健康检查 |
| [internal/mcp](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/mcp/http_server.go) | [server.go](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/mcp/server.go) 实现 MCP 核心协议（19 个 Tools / 4 个 Resources / Progress / Cancellations）；[http_server.go](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/mcp/http_server.go) 提供 `/mcp`、`/sse`、`/messages`、`/health` 及可选 Bearer Token 校验 |
| [internal/tools](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/tools/dispatcher.go) | [definitions.go](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/tools/definitions.go) 定义 19 个 MCP 工具 Schema；[dispatcher.go](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/tools/dispatcher.go) 无拦截直通分发全部浏览器能力，串联策略路由、Stealth 两阶段协调（`stealth_resolve` → Win32 OS 输入 → `stealth_diff`）与 `browser://capabilities` 诊断 |
| [internal/policy](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/policy/router.go) | 零延迟域名策略路由器：强风控域名自动路由 `stealth`（零 CDP，可通过 `mode="turbo"` 显式覆盖），默认禁用人工休眠节流（`DisableThrottle: true`） |
| [internal/osinput](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/osinput/osinput_windows.go) | 纯 Go (`CGO_ENABLED=0`) Win32 `user32`/`shcore` 系统输入引擎：Per-Monitor V2 DPI 感知映射、三次贝塞尔鼠标轨迹、2D 高斯点击采样、惯性滚轮拆分与 Unicode 剪贴板安全输入（附跨平台空实现桩 [osinput_other.go](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/osinput/osinput_other.go)） |
| [internal/native](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/native/host.go) | Chrome Native Messaging 4 字节小端帧编解码（单帧上限 1 MiB）、心跳保活、IPC 监听与中继（`relay.go`） |
| [internal/dataplane](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/dataplane/server.go) | 仅绑定 `127.0.0.1` 的随机端口 HTTP 数据面：`POST /upload`（解决 1 MiB 帧限制，阈值 512 KiB、TTL 60s）与 `POST /ipc/handover_complete` |
| [internal/installer](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/installer/installer.go) | 纯 Go Native Messaging 自动安装/卸载：Windows 写入 `HKCU\Software\{Google\Chrome,Microsoft\Edge,BraveSoftware\Brave-Browser}\NativeMessagingHosts\com.ghostpilot.bridge` |
| [internal/protocol](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/protocol/constants.go) | MCP / Native Wire 协议常量、统一错误码（[errors.go](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/protocol/errors.go)）、Tool/Action 数据结构 |
| [internal/integration](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/integration/e2e_test.go) | Bridge 全链路端到端 Go 集成测试 |

### 3.3 `packages/extension`（Chrome MV3 浏览器扩展）

| 模块路径 | 核心职责与关键实现 |
| :--- | :--- |
| [src/service-worker.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/service-worker.ts) | MV3 扩展主控：15s Ping + `chrome.alarms` 三重保活、请求级 `cancel_request` 中断、无拦截 24 类扩展动作分发、Console 日志追踪与 Side Panel RPC |
| [src/cdp-manager.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/cdp-manager.ts) | Turbo 模式 `chrome.debugger` 生命周期管理：Chromium 受限 URL 防护、OOPIF 子 iframe 自动挂载、**延迟 `Runtime.enable`**（`lazyRuntime: true`）、后台聚焦模拟（`focusEmulation: true`） |
| [src/stealth/dom-perception.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/stealth/dom-perception.ts) | **零 CDP Stealth 感知引擎**：在隔离世界穿透遍历 **Open Shadow DOM**、同源 iframe，支持 `overflow` 祖先裁剪判定、`viewportOnly: false` 全页元素映射、表单/ARIA 状态采集（`disabled`/`checked`/`selected`/`expanded`/`scrollable`）与零 CDP `<select>` 选择 |
| [src/handlers/stealth.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/handlers/stealth.ts) | Stealth 服务端处理器：`handleStealthSnapshot`（透传 `viewportOnly`/`sanitize` 与 PNG/JPEG 截图）、`handleStealthResolve`（滚动入视与最小化恢复）、`handleStealthDiff`、`handleStealthSelectOption` |
| [src/handlers/snapshot.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/handlers/snapshot.ts) | Turbo 快照处理器：`DOMSnapshot` 加速索引、绘制序遮挡检测、ARIA 表单状态与可滚动轴探测、Set-of-Mark 叠加、支持 `fullPage: true` 整页与 PNG/WebP/JPEG 裁剪截图（默认原始无脱敏） |
| [src/handlers/interact.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/handlers/interact.ts) | Turbo 交互执行器：支持 `actions[1..10]` 批处理、新增 `scroll_into_view` 与 `wait_for`（含 Stealth 模式支持）、5 维动作差异反馈 |
| [src/handlers/query.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/handlers/query.ts) / [console.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/handlers/console.ts) | 网页深层观测：Shadow-DOM 穿透 CSS/文本查询（含属性/计算样式/`outerHTML`）与零 CDP 页面 Console/未捕获异常采集 |
| `src/handlers/{windows,cookies,storage,downloads,history,bookmarks,clipboard,intercept,capabilities}.ts` | 浏览器全权限原生能力套件与 `browser://capabilities` 诊断接口 |
| [src/handlers/window-utils.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/handlers/window-utils.ts) | 窗口状态守卫 `ensureWindowVisibleAndFocused`：自动识别 Chrome `"minimized"` 状态并恢复为 `"normal"` |
| [src/perception/sanitizer.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/perception/sanitizer.ts) | 默认旁路（`sanitize: false` / `redact: false`），保留 PUA 与自定义混淆字体探测（`kanzhun`/`iboss`）与显式请求时的脱敏/Nonce 封装工具 |
| [src/tab-auth.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/tab-auth.ts) | 全权限直通授权管理器：所有非 Chromium 受限标签页默认永久允许 |
| [src/network-monitor.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/network-monitor.ts) | 每标签页 50 条网络环形缓冲，默认输出原始 URL 与响应体（`redact: true` 可按需脱敏） |
| [src/transient-events.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/transient-events.ts) | 瞬态事件缓冲：捕获 JS 弹窗、下载完成事件与新建弹窗 Tab |
| [src/handlers/scan-virtual-list.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/handlers/scan-virtual-list.ts) | 虚拟列表重叠视口增量扫描与内容哈希去重（兼容 Turbo/Stealth） |
| [src/handlers/extract-content.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/handlers/extract-content.ts) | 结构化内容抽取（支持 `main_content` / `user_selection` / `tables` / `html` / `links` 及可选 `selector`，默认原始输出） |
| [src/sidepanel/*](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/sidepanel/main.ts) | Chrome Side Panel 控制台：展示 Bridge 连接状态、`file://` 与无痕权限状态、已打开标签页概览、共享页面上下文、HITL 人工接管卡片与实时日志 |

---

## 4. 双引擎运行机制与反爬应对实践

### 4.1 零延迟域名策略路由

在 [packages/bridge/internal/policy/router.go](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/policy/router.go) 中，当调用参数 `mode` 为 `"auto"` 或省略时：
- **默认 Stealth 域名列表**：`zhipin.com`、`meituan.com`、`xiaohongshu.com`、`taobao.com`、`douyin.com`（支持环境变量 `WB_STEALTH_DOMAINS` 追加，逗号分隔）。
- **路由结果**：命中强风控域名或其子域 → 自动切换 **`stealth`**（零 CDP + OS 级拟人输入，也可显式传入 `mode="turbo"` 覆盖）；其余域名 → 使用 **`turbo`**。
- **全速执行**：默认关闭人工行为节流延迟（`DisableThrottle: true`），如确需限速可通过配置 `WB_STEALTH_MIN_DELAY_MS`、`WB_STEALTH_MAX_DELAY_MS` 启用。

### 4.2 在 BOSS直聘（`zhipin.com`）真机对抗中沉淀的技术要点

通过针对真实 Chrome 浏览器与 `https://www.zhipin.com` 的实机探测，验证并落地了以下针对性工程设计：

1. **规避 `chrome.debugger` / `Runtime.enable` 反制关页**：
   - 真机实测表明，在 `zhipin.com` 挂载 `chrome.debugger`（`Runtime.enable`）后数秒内，站点风控脚本（`security/121/geek/index.js`）会触发主动反制：单历史标签页调用 `window.close()` 自闭，多历史标签页调用 `history.back()` 回退。
   - **GhostPilot 应对**：在 Stealth 模式下严格遵守零 CDP 原则，整个快照、悬浮展开、点击、输入、滚动均不触发 `chrome.debugger.attach`；而在 Turbo 模式下通过 `lazyRuntime: true` 延迟开启 `Runtime.enable`。
2. **纯 CSS `:hover` 菜单与真实 OS 鼠标轨迹**：
   - 例如 BOSS直聘个人中心“感兴趣”列表中的“取消感兴趣”按钮仅在指针悬停卡片时由 CSS `:hover` 呈现。Stealth 模式先通过隔离世界解析目标包围盒并滚动入视，再由 Win32 `SendInput` 走三次贝塞尔曲线 + 2D 高斯采样点移动真实光标触发原生 `:hover` 状态与点击。
3. **字体混淆与 PUA 薪资保护**：
   - 真机实测捕获到 BOSS直聘加载了 `kanzhun-Regular` 与 `iboss` 自定义字体，且列表薪资字段返回 `\uE000-\uF8FF` 私有码点（如 DOM 中 `-K` 实为 `9-12K`）。
   - **GhostPilot 应对**：[sanitizer.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/perception/sanitizer.ts) 与 Stealth 引擎 [dom-perception.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/stealth/dom-perception.ts) 会统一标记 `[unreliable_text]` 并递增 `unreliableTextCount`，提示 Agent 结合 `includeScreenshot=true, som=true` 截图读取视觉数字。
4. **窗口最小化恢复 & 反制关页快速失败**：
   - 真机实测发现 Chrome 最小化时 `chrome.windows.update({ focused: true })` 不会取消最小化，且 `outerWidth === 0`。通过 [window-utils.ts](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension/src/handlers/window-utils.ts) 自动恢复 `"normal"` 状态，并在扩展和 Go 侧同时拦截 `0x0` 视口坐标，防止向屏幕 `(0, 0)` 盲点。

---

## 5. MCP 工具、资源与环境变量规范

### 5.1 对外暴露的 19 个 MCP Tools

定义于 [packages/bridge/internal/tools/definitions.go](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge/internal/tools/definitions.go)：

| 工具名 | 核心参数摘要 | 功能说明 |
| :--- | :--- | :--- |
| `browser_snapshot` | `tabId`, `mode`, `includeScreenshot`, `som`, `viewportOnly`, `fullPage`, `format`, `quality`, `clip`, `sanitize` | 获取 Shadow DOM/ARIA 状态、`obscuredBy`、`scrollable` 与可选 SoM 整页/区域截图（默认原始无脱敏） |
| `browser_interact` | `tabId`, `snapshotId`, `op` 或 `actions[1..10]`, `elementId`, `point`, `text`, `value`, `key`, `modifiers`, `deltaX`, `deltaY`, `targetElementId`, `targetPoint`, `accept`, `promptText`, `durationMs`, `selector`, `waitText`, `waitState`, `urlContains`, `mode`, `returnSnapshot` | 执行 14 种单步或批量原子交互（含 `scroll_into_view`、`wait_for`、Stealth `select_option`）并返回 Action Diff |
| `browser_eval_js` | `tabId`, `expression`, `frameId`, `mode` (`auto`/`turbo`/`stealth`) | 在 Main World 执行 JS；`stealth` 模式自动路由无 CDP `chrome.scripting.executeScript` |
| `browser_network` | `tabId`, `action`(`list`/`get_body`), `requestId`, `urlPattern`, `redact` | 查询近期 XHR/Fetch 列表或响应体（默认原始输出，可显式设 `redact=true`） |
| `browser_upload` | `tabId`, `elementId`, `filePaths` | 通过 CDP `DOM.setFileInputFiles` 无路径限制上传本地文件至 `<input type="file">` |
| `browser_tabs` | `action`(`list`/`open`/`close`/`activate`/`navigate`/`back`/`reload`/`restore_closed`), `url`, `tabId`, `sessionId` | 完整标签页生命周期控制与最近关闭会话恢复 |
| `browser_handover` | `tabId`, `reason` | 仅当 Agent 主动需要人类介入时挂起并请求接管 |
| `browser_scan_virtual_list` | `tabId`, `containerId`, `itemSelector`, `maxScreens`(1–20), `stepRatio`(0.4–0.95), `dedupFields`, `mode` | 针对职位列表、评论流等虚拟列表重叠滚屏去重采集 |
| `browser_extract_content` | `tabId`, `scope`(`main_content`/`user_selection`/`tables`/`html`/`links`), `selector`, `maxChars`, `tableFormat`, `wrapUntrusted` | 抽取正文、选区、表格、原始 HTML 或全部页面链接（默认原始输出） |
| `browser_windows` | `action`(`list`/`get`/`create`/`update`/`close`), `windowId`, `url`/`urls`, `incognito`, `state`, `type`, `left`/`top`/`width`/`height` | 多窗口管理，支持创建无痕窗口、弹窗及窗口尺寸/位置/最大化最小化控制 |
| `browser_cookies` | `action`(`list`/`get`/`set`/`remove`/`clear`), `url`, `domain`, `name`, `value`, `httpOnly`, `secure`, `sameSite` | 全域 Cookie 读取、注入、删除与清理 |
| `browser_storage` | `action`(`get`/`set`/`remove`/`clear`/`clear_browsing_data`), `tabId`, `storageType`, `key`, `value`, `origins`, `dataTypes` | 读写 `localStorage` / `sessionStorage` 及按源清理缓存/IndexedDB/Cookies |
| `browser_downloads` | `action`(`list`/`download`/`pause`/`resume`/`cancel`/`open`/`show`/`erase`/`remove_file`), `downloadId`, `url`, `filename` | 触发下载任务并管理本地下载生命周期 |
| `browser_history` | `action`(`search`/`add`/`delete_url`/`delete_range`/`delete_all`), `text`, `url`, `startTime`, `endTime` | 检索与管理浏览器历史记录 |
| `browser_bookmarks` | `action`(`get_tree`/`search`/`create`/`update`/`remove`), `id`, `parentId`, `title`, `url` | 读写与整理浏览器书签 |
| `browser_clipboard` | `action`(`read`/`write`), `text`, `tabId` | 读取或写入系统剪贴板 |
| `browser_intercept` | `action`(`list`/`add_rule`/`remove_rule`/`clear`), `ruleId`, `urlFilter`, `regexFilter`, `ruleAction`, `redirectUrl`, `requestHeaders`, `responseHeaders` | 基于 `declarativeNetRequest` 动态阻断、重定向或改写请求/响应头 |
| `browser_query` | `tabId`, `selector`, `text`, `limit`, `includeHtml`, `computedStyles` | Shadow DOM 穿透选择器与文本匹配检索，返回属性、坐标、计算样式及 `outerHTML` |
| `browser_console` | `tabId`, `action`(`enable`/`list`/`clear`), `level` | 零 CDP 捕获并检索页面 `console.*` 与未捕获脚本错误/Promise Rejection |

### 5.2 对外暴露的 4 个 MCP Resources

| Resource URI | 含义 |
| :--- | :--- |
| `browser://tabs/authorized` | 当前已打开全部可操控标签页实时列表 |
| `browser://context/shared` | 用户通过 Side Panel 主动共享的页面 URL、标题与选中文本 |
| `browser://downloads/recent` | 近期触发的下载记录与本地文件路径 |
| `browser://capabilities` | 运行时权限诊断：扩展 ID、已声明权限、Chrome 受限 URL 前缀，以及 `isAllowedIncognitoAccess` / `isAllowedFileSchemeAccess` 状态提示 |

### 5.3 环境变量配置清单

| 变量名 | 所属模块 | 作用 |
| :--- | :--- | :--- |
| `WB_MCP_TOKEN` | MCP HTTP Server | 可选 Bearer Token 认证（非空时 HTTP 请求需携带 `Authorization: Bearer <token>`） |
| `WB_BRIDGE_IPC` | Native IPC | 覆盖默认 Windows 命名管道（`\\.\pipe\ghostpilot-bridge`）或 POSIX Socket 路径 |
| `WB_STEALTH_DOMAINS` | Policy Router | 追加强制默认走 `stealth` 模式的域名列表（逗号分隔） |
| `WB_STEALTH_MIN_DELAY_MS` / `WB_STEALTH_MAX_DELAY_MS` | Policy Router | 可选启用 Stealth 连续操作随机延迟区间（默认 `0`，即关闭人工延迟） |

---

## 6. 构建、打包与交付物部署指南

### 6.1 一键构建全量发布包（Windows）

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1
```

脚本执行流程（详见 [scripts/build-release.ps1](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/scripts/build-release.ps1)）：
1. 读取或初始化 RSA-2048 签名密钥 [certs/ghostpilot-extension.pem](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/certs/ghostpilot-extension.pem)，派生固定扩展 ID `lfpnoblmnfnpjlpddgkddccoepohphge`。
2. `CGO_ENABLED=0` 静态编译 [packages/bridge](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/bridge) 输出 `packages/bridge/dist/ghostpilot.exe` 并拷贝到 `release/ghostpilot.exe`。
3. 在 [packages/extension](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/packages/extension) 执行 `npm run typecheck && npm run build`。
4. 装配 `release/extension/`、压缩 `release/ghostpilot-extension.zip`，并调用零依赖 Node 脚本 [scripts/pack-crx3.mjs](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/scripts/pack-crx3.mjs) 打包生成并验签 `release/ghostpilot-extension.crx`。

> [!IMPORTANT]
> **Chrome 正式版安装策略说明**：若将 `release/ghostpilot-extension.crx` 直接拖入正式版 Chrome（非企业策略白名单环境），Chrome 会以 `disable_reasons: [256]`（`DISABLE_NOT_VERIFIED`）停用非应用商店 `.crx`。实机使用请务必在 `chrome://extensions/` 开启 **开发者模式**，点击 **加载已解压的扩展程序** 并选择 `release/extension/` 目录；由于目录内的 [manifest.json](file:///d:/WorkSpace/CoffeeTalk/gemini-bot/release/extension/manifest.json) 已内置同一份 `"key"`，其扩展 ID 与 `.crx` 完全一致（`lfpnoblmnfnpjlpddgkddccoepohphge`），可与 `ghostpilot.exe` 自动注册的 Native Messaging Host 无缝匹配。

### 6.2 Agent Harness 接入配置示例

- **Streamable HTTP（推荐：直接双击运行 `release/ghostpilot.exe`）**
  ```json
  {
    "mcpServers": {
      "ghostpilot": {
        "url": "http://127.0.0.1:19222/mcp"
      }
    }
  }
  ```
- **Legacy SSE**
  ```json
  {
    "mcpServers": {
      "ghostpilot": {
        "url": "http://127.0.0.1:19222/sse"
      }
    }
  }
  ```
- **Stdio（先执行 `ghostpilot.exe install`）**
  ```json
  {
    "mcpServers": {
      "ghostpilot": {
        "command": "D:\\你的路径\\release\\ghostpilot.exe"
      }
    }
  }
  ```

---

## 7. 验证与质量保障体系

| 验证层级 | 执行命令 | 覆盖范围 |
| :--- | :--- | :--- |
| **Go 核心单元测试** | `cd packages/bridge && go test -count=1 ./... -timeout 90s` | 全部 10 个 Go 包：协议、Native 编解码与中继、HTTP 数据面、策略路由、Win32 输入、安装器、MCP HTTP/SSE/Stdio、工具调度与集成测试 |
| **Chrome 扩展检查** | `cd packages/extension && npm run typecheck && npm test` | `tsc --noEmit` + Vitest 9 个测试文件（CDP Manager、NetworkMonitor、Snapshot、Interact、ActionDiff、Stealth DOM、Full-Permission APIs & Service Worker 等） |
| **CRX3 签名校验** | `node scripts/pack-crx3.mjs --verify release/ghostpilot-extension.crx` | 验证 CRX3 头结构、RSA-2048 签名合法性与固定扩展 ID 一致性 |
| **Bridge E2E 测试** | `cd tests/e2e && npx vitest run tests/bridge/f02-mcp-stdio.test.ts tests/bridge/f03-native-framing.test.ts tests/bridge/f04-dual-mode-ipc.test.ts tests/bridge/f05-dataplane.test.ts tests/bridge/f06-manifest-install.test.ts` | Stdio MCP、4 字节 Native 帧、双模 IPC、512 KiB HTTP 数据面卸载与安装脚本 |
| **真机交互回归** | 启动 `release/ghostpilot.exe` + Chrome 加载 `release/extension/` | 实机驱动 `zhipin.com` 检索、SoM 截图、字体混淆标识、悬停展开与“取消感兴趣”操作 |

---

## 8. 已完成与保留兼容标识对照

| 标识项 | 当前状态 |
| :--- | :--- |
| 交付产物名称 | 已统一：`release/ghostpilot.exe`、`release/ghostpilot-extension.crx`、`release/ghostpilot-extension.zip`、`release/extension/` |
| 扩展签名私钥与固定 ID | 已统一：`certs/ghostpilot-extension.pem`（扩展 ID 保持 `lfpnoblmnfnpjlpddgkddccoepohphge` 不变） |
| Native Host / IPC / MCP | 已统一：`com.ghostpilot.bridge`、`\\.\pipe\ghostpilot-bridge` / `ghostpilot-bridge.sock`、`MCPServerName = "ghostpilot"` |
| 扩展展示名称 | 已统一：`GhostPilot`（`manifest.json`）、`GhostPilot Console`（`sidepanel.html`）、`GhostPilot Handover:` 横幅 |
| 内部 Go Module / 环境变量 | 保留兼容不变：`github.com/workbuddy/wb-bridge`、`WB_*` 环境变量前缀、`cmd/wb-bridge` 源码目录 |
