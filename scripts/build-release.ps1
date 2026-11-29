# Build & package the final GhostPilot deliverable bundle:
#   release/
#     ├── ghostpilot.exe             (standalone zero-dependency MCP Server + Native Host + OS Stealth Input)
#     ├── ghostpilot-extension.crx   (CRX3 signed Chrome/Edge extension, fixed ID lfpnoblmnfnpjlpddgkddccoepohphge)
#     ├── ghostpilot-extension.zip   (zipped extension archive)
#     ├── extension/                 (unpacked MV3 extension fallback directory)
#     └── README.md                  (3-step setup & Agent Harness MCP config guide)
param(
    [string]$KeyPath = ""
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
$BridgeDir = Join-Path $Root "packages\bridge"
$ExtDir = Join-Path $Root "packages\extension"
$ReleaseDir = Join-Path $Root "release"
$ReleaseExtDir = Join-Path $ReleaseDir "extension"
$ReleaseZip = Join-Path $ReleaseDir "ghostpilot-extension.zip"
$ReleaseCrx = Join-Path $ReleaseDir "ghostpilot-extension.crx"
$PackScript = Join-Path $PSScriptRoot "pack-crx3.mjs"

if (-not $KeyPath) {
    $KeyPath = Join-Path $Root "certs\ghostpilot-extension.pem"
}

Write-Host "[1/5] Ensuring RSA-2048 extension signing key..."
$KeyInfoJson = node $PackScript --init-key $KeyPath
$KeyInfo = $KeyInfoJson | ConvertFrom-Json
$ExtId = $KeyInfo.extensionId
Write-Host "      Extension ID : $ExtId"
Write-Host "      Signing Key  : $($KeyInfo.pemPath)"

Write-Host "[2/5] Building ghostpilot.exe (static Go binary)..."
Push-Location $BridgeDir
try {
    $env:CGO_ENABLED = "0"
    go build -ldflags="-s -w" -o (Join-Path $BridgeDir "dist\ghostpilot.exe") ./cmd/wb-bridge/
} finally {
    Pop-Location
}

Write-Host "[3/5] Building Chrome MV3 Extension..."
Push-Location $ExtDir
try {
    npm run typecheck
    npm run build
} finally {
    Pop-Location
}

Write-Host "[4/5] Assembling release/ directory & packing CRX3..."
if (-not (Test-Path $ReleaseDir)) {
    New-Item -ItemType Directory -Path $ReleaseDir -Force | Out-Null
}
if (Test-Path $ReleaseExtDir) {
    Remove-Item -Recurse -Force $ReleaseExtDir
}
New-Item -ItemType Directory -Path $ReleaseExtDir -Force | Out-Null

# Clean up legacy pre-rebrand release artifacts when unlocked
foreach ($legacyFile in @("workbuddy-extension.crx", "workbuddy-extension.zip", "com.workbuddy.bridge.json", "wb-bridge.exe")) {
    $legacyPath = Join-Path $ReleaseDir $legacyFile
    if (Test-Path $legacyPath) {
        try {
            Remove-Item -Force $legacyPath
        } catch {
            Write-Warning "Legacy artifact $legacyFile is currently locked by a running process and will remain until stopped."
        }
    }
}

$SrcBridgeExe = Join-Path $BridgeDir "dist\ghostpilot.exe"
$DstBridgeExe = Join-Path $ReleaseDir "ghostpilot.exe"
try {
    Copy-Item -Force $SrcBridgeExe $DstBridgeExe
} catch {
    Write-Warning "release\ghostpilot.exe is currently running and locked; fresh binary is at $SrcBridgeExe (close running ghostpilot.exe and re-run build-release.ps1)."
}
Copy-Item -Recurse -Force (Join-Path $ExtDir "dist\*") $ReleaseExtDir

if (Test-Path $ReleaseZip) {
    Remove-Item -Force $ReleaseZip
}
Compress-Archive -Path (Join-Path $ReleaseExtDir "*") -DestinationPath $ReleaseZip -Force

$PackJson = node $PackScript --zip $ReleaseZip --key $KeyPath --out $ReleaseCrx
$PackRes = $PackJson | ConvertFrom-Json
if (-not $PackRes.valid) {
    throw "CRX3 signature verification failed!"
}
Write-Host "      CRX3 Packed  : $ReleaseCrx ($($PackRes.sizeBytes) bytes, verified=true)"

$ReadmeContent = @"
# GhostPilot（灵驭）浏览器 MCP 交付包

本交付包无需安装 Node.js、Python 或任何外部运行时，包含：

1. ``ghostpilot.exe`` — 独立可执行程序（内置 MCP Streamable HTTP / SSE / stdio 服务、Native Messaging 自动注册与 OS 级拟人输入）
2. ``ghostpilot-extension.crx`` — 已签名的 CRX3 浏览器扩展安装包（固定 ID：``$ExtId``）
3. ``extension/``（及 ``ghostpilot-extension.zip``）— 解压版浏览器扩展（当 Chrome 正式版拦截非商店 CRX 时可一键加载）

---

## 三步快速使用

### 第 1 步：运行可执行程序启动 MCP 服务

直接**双击运行 ``ghostpilot.exe``**（或在终端执行 ``.\ghostpilot.exe serve``）：

- 程序会自动将自身注册为 Chrome / Edge / Brave 的 Native Messaging Host（``com.ghostpilot.bridge``，写入当前用户注册表，无需管理员权限）。
- 自动在本地启动 MCP 服务：
  - **Streamable HTTP MCP**: ``http://127.0.0.1:19222/mcp``
  - **Legacy SSE MCP**: ``http://127.0.0.1:19222/sse``
  - **健康检查与连接状态**: ``http://127.0.0.1:19222/health``

### 第 2 步：安装浏览器扩展插件

1. 打开 Chrome 或 Edge，访问 ``chrome://extensions/``（Edge 为 ``edge://extensions/``）
2. 打开右上角 **开发者模式 (Developer mode)**
3. **方式 1（解压目录加载 — Chrome 正式版推荐）**：点击 **加载已解压的扩展程序 (Load unpacked)**，选择 ``extension`` 文件夹（扩展 ID 与 CRX 完全一致，均为 ``$ExtId``）
4. **方式 2（CRX 安装）**：将 ``ghostpilot-extension.crx`` 直接拖入扩展页面并确认添加（仅限允许非商店 CRX 的策略/测试版环境）
5. 安装后 ``ghostpilot.exe`` 控制台将立即显示 ``[CONNECTED] Chrome 扩展已连接!``；点击工具栏 GhostPilot 图标可打开 Side Panel 控制台

### 第 3 步：在 Agent Harness 中配置 MCP 服务

#### 方式 A：Streamable HTTP 模式（推荐 — 配合双击常驻运行的 ``ghostpilot.exe``）

``````json
{
  "mcpServers": {
    "ghostpilot": {
      "url": "http://127.0.0.1:19222/mcp"
    }
  }
}
``````

> 若 Agent Harness 仅支持旧版 SSE 传输，将 ``url`` 改为 ``http://127.0.0.1:19222/sse``。

#### 方式 B：Stdio 模式（由 Agent Harness 自动拉起，无需提前手动运行）

先执行一次 ``.\ghostpilot.exe install``，然后配置：

``````json
{
  "mcpServers": {
    "ghostpilot": {
      "command": "D:\\你的路径\\ghostpilot.exe"
    }
  }
}
``````
"@

[System.IO.File]::WriteAllText((Join-Path $ReleaseDir "README.md"), $ReadmeContent, [System.Text.UTF8Encoding]::new($false))

Write-Host "[5/5] Done! Release bundle generated at: $ReleaseDir"
Get-ChildItem $ReleaseDir | Format-Table Name, Length, LastWriteTime -AutoSize
