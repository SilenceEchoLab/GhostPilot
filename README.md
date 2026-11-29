# GhostPilot（灵驭）

> **Zero-CDP, OS-Level Browser Control for AI Agents.**  
> 面向 AI Agent Harness 的双引擎真机浏览器操控系统：单个静态 Go 可执行程序（`ghostpilot.exe`） + Chrome MV3 扩展（`GhostPilot`）。

---

## 核心特性

- **双引擎自适应路由**：
  - **Turbo 模式（CDP）**：基于 `chrome.debugger` 的高速无障碍树快照、绘制序遮挡检测、网络环形缓冲监听与后台焦点模拟（`lazyRuntime: true`）。
  - **Stealth 模式（零 CDP + OS 拟人输入）**：在 BOSS直聘 等强风控站点自动零 CDP 运行，通过隔离世界（Isolated World）读取 DOM，并由纯 Go Win32 `SendInput` 驱动三次贝塞尔鼠标轨迹、2D 高斯点击采样与惯性滚轮。
- **即插即用单一交付**：
  - 支持 **Streamable HTTP**（`http://127.0.0.1:19222/mcp`）、**Legacy SSE**（`http://127.0.0.1:19222/sse`）与 **Stdio** 三种 MCP 传输。
  - 双击或运行 `ghostpilot.exe serve` 自动注册当前用户级 Chrome / Edge / Brave Native Messaging Host（`com.ghostpilot.bridge`）。
- **安全与人机接管护栏**：
  - Tab Group 工作区隔离、提示词注入清洗 + 随机 Nonce 边界、PUA/自定义字体混淆检测（`kanzhun` / `iboss` / 私有码点）、域级 1 分钟预算限制、只读风控熔断器与 **HITL 人工接管（`browser_handover`）**。

---

## 仓库结构

```text
GhostPilot/
├── certs/                      # 运行 build-release.ps1 自动生成的 RSA-2048 密钥目录（私钥本身已被 .gitignore 忽略）
├── docs/
│   └── GHOSTPILOT_ENGINEERING.md   # 完整工程架构、协议与设计说明文档
├── packages/
│   ├── bridge/                 # Go 1.22+ 静态 MCP Bridge & OS 拟人输入引擎
│   └── extension/              # TypeScript + Vite + CRXJS Chrome MV3 扩展
├── scripts/
│   ├── build-release.ps1       # 一键构建 release/ 交付包（exe + extension + crx + zip）
│   └── pack-crx3.mjs           # 零依赖 Chrome CRX3 打包与验签脚本
└── tests/e2e/                  # Bridge / Extension / Tools 集成与端到端测试套件
```

---

## 快速构建与部署

### 环境要求
- Go `1.22+`
- Node.js `18+` & npm
- Windows（支持 Win32 OS 级 Stealth 输入；macOS / Linux 支持 Turbo MCP 与扩展桥接）

### 一键构建发布包

```powershell
# 安装扩展与 E2E 测试依赖（首次）
cd packages/extension && npm ci && cd ../..
cd tests/e2e && npm ci && cd ../..

# 构建完整交付产物至 release/
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1
```

构建完成后将在 `release/` 下生成：
- `ghostpilot.exe` — 静态单二进制 MCP Server & Native Host
- `extension/` — Chrome MV3 解压版扩展目录（固定扩展 ID，推荐 Chrome 正式版开发者模式加载）
- `ghostpilot-extension.crx` / `ghostpilot-extension.zip` — 已签名 CRX3 安装包与归档
- `README.md` — 终端用户三步配置指南

---

## Agent Harness 接入示例

运行 `release/ghostpilot.exe` 后，在 Agent Harness 配置：

```json
{
  "mcpServers": {
    "ghostpilot": {
      "url": "http://127.0.0.1:19222/mcp"
    }
  }
}
```

或使用 Stdio 模式（先执行 `ghostpilot.exe install`）：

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

## 运行测试

```powershell
# Go Bridge 单元测试（11 个包）
cd packages/bridge && go test -count=1 ./... -timeout 90s

# Chrome 扩展类型检查与单元测试（10 个测试文件）
cd packages/extension && npm run typecheck && npm test

# Bridge E2E 集成测试
cd tests/e2e && npx vitest run tests/bridge/f02-mcp-stdio.test.ts tests/bridge/f03-native-framing.test.ts tests/bridge/f04-dual-mode-ipc.test.ts tests/bridge/f05-dataplane.test.ts tests/bridge/f06-manifest-install.test.ts
```

更多架构细节、MCP 工具清单、环境变量与反爬实践，请参阅 [docs/GHOSTPILOT_ENGINEERING.md](docs/GHOSTPILOT_ENGINEERING.md)。
