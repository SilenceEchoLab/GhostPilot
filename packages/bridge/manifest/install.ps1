# GhostPilot Native Messaging Host installer — Windows (PowerShell)
# Usage:
#   .\install.ps1 [-BinaryPath "C:\...\ghostpilot.exe"] [-ExtensionId "lfpnoblmnfnpjlpddgkddccoepohphge"]
#   .\install.ps1 -Uninstall [-BinaryPath "C:\...\ghostpilot.exe"]
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$BinaryPath = (Join-Path $PSScriptRoot "..\dist\ghostpilot.exe"),
    [string]$ExtensionId = "lfpnoblmnfnpjlpddgkddccoepohphge",
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$RegBases = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.ghostpilot.bridge",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.ghostpilot.bridge",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.ghostpilot.bridge"
)

if ($Uninstall) {
    foreach ($regPath in $RegBases) {
        if (Test-Path $regPath) {
            if ($PSCmdlet.ShouldProcess($regPath, "Remove NativeMessagingHosts registry key")) {
                Remove-Item -Path $regPath -Recurse -Force
                Write-Host "Removed: $regPath"
            }
        }
    }

    $ManifestDir = $null
    if ($BinaryPath) {
        if (Test-Path $BinaryPath) {
            $ResolvedBinary = (Resolve-Path $BinaryPath).Path
            $ManifestDir = Split-Path -Parent $ResolvedBinary
        } else {
            $ManifestDir = Split-Path -Parent $BinaryPath
        }
    }
    if ($ManifestDir) {
        $ManifestPath = Join-Path $ManifestDir "com.ghostpilot.bridge.json"
        if (Test-Path $ManifestPath) {
            if ($PSCmdlet.ShouldProcess($ManifestPath, "Remove NativeMessagingHosts manifest file")) {
                Remove-Item -Path $ManifestPath -Force
                Write-Host "Removed manifest: $ManifestPath"
            }
        }
    }

    Write-Host "Uninstallation complete."
    exit 0
}

if ($ExtensionId -cnotmatch '^[a-p]{32}$') {
    Write-Error "Invalid ExtensionId '$ExtensionId': expected 32 lowercase characters in range a-p."
    exit 1
}

if (-not (Test-Path $BinaryPath)) {
    Write-Error "Binary not found at: $BinaryPath"
    exit 1
}

$TemplatePath = Join-Path $PSScriptRoot "com.ghostpilot.bridge.json.tmpl"
if (-not (Test-Path $TemplatePath)) {
    Write-Error "Manifest template not found at: $TemplatePath"
    exit 1
}

$ResolvedBinary = (Resolve-Path $BinaryPath).Path
$EscapedBinary = $ResolvedBinary.Replace('\', '\\').Replace('"', '\"')

$TemplateContent = [System.IO.File]::ReadAllText($TemplatePath, [System.Text.UTF8Encoding]::new($false))
$ManifestContent = $TemplateContent.Replace("__BRIDGE_BINARY_PATH__", $EscapedBinary).Replace("__EXTENSION_ID__", $ExtensionId)

# Write BOM-free UTF-8 manifest file next to the binary
$ManifestPath = Join-Path (Split-Path -Parent $ResolvedBinary) "com.ghostpilot.bridge.json"
if ($PSCmdlet.ShouldProcess($ManifestPath, "Write BOM-free UTF-8 Native Messaging manifest")) {
    [System.IO.File]::WriteAllText($ManifestPath, $ManifestContent, [System.Text.UTF8Encoding]::new($false))
    Write-Host "Wrote manifest: $ManifestPath"
}

foreach ($regPath in $RegBases) {
    try {
        if ($PSCmdlet.ShouldProcess($regPath, "Register NativeMessagingHost -> $ManifestPath")) {
            if (-not (Test-Path $regPath)) {
                New-Item -Path $regPath -Force | Out-Null
            }
            Set-ItemProperty -Path $regPath -Name "(Default)" -Value $ManifestPath
            Write-Host "Registered: $regPath"
        }
    } catch {
        Write-Warning "Could not register $regPath : $_"
    }
}

Write-Host ""
Write-Host "Installation complete. Restart Chrome / Edge / Brave to apply."
