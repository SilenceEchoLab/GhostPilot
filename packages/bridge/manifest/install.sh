#!/usr/bin/env bash
# GhostPilot Native Messaging Host installer — macOS / Linux
# Usage:
#   ./install.sh [<path-to-ghostpilot-binary>] [<extension-id>]
#   ./install.sh --uninstall
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE_PATH="$SCRIPT_DIR/com.ghostpilot.bridge.json.tmpl"
DEFAULT_EXT_ID="lfpnoblmnfnpjlpddgkddccoepohphge"
MANIFEST_NAME="com.ghostpilot.bridge.json"

UNINSTALL=0
BINARY=""
EXT_ID=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    --extension-id)
      EXT_ID="${2:-}"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 [--uninstall] [--extension-id <id>] [<path-to-wb-bridge> [<extension-id>]]"
      exit 0
      ;;
    *)
      if [[ -z "$BINARY" ]]; then
        BINARY="$1"
      elif [[ -z "$EXT_ID" ]]; then
        EXT_ID="$1"
      else
        echo "Unexpected argument: $1" >&2
        exit 1
      fi
      shift
      ;;
  esac
done

EXT_ID="${EXT_ID:-$DEFAULT_EXT_ID}"

# Determine install paths per browser
declare -a PATHS=()
if [[ "${OSTYPE:-}" == "darwin"* ]]; then
  PATHS+=(
    "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
    "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
    "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
    "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  )
else
  PATHS+=(
    "$HOME/.config/google-chrome/NativeMessagingHosts"
    "$HOME/.config/chromium/NativeMessagingHosts"
    "$HOME/.config/microsoft-edge/NativeMessagingHosts"
    "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  )
fi

if [[ "$UNINSTALL" -eq 1 ]]; then
  for dir in "${PATHS[@]}"; do
    target="$dir/$MANIFEST_NAME"
    if [[ -f "$target" ]]; then
      rm -f "$target"
      echo "Removed: $target"
    fi
  done
  echo "Uninstallation complete."
  exit 0
fi

if [[ -z "$BINARY" ]]; then
  BINARY="$SCRIPT_DIR/../dist/ghostpilot"
fi

if [[ ! "$EXT_ID" =~ ^[a-p]{32}$ ]]; then
  echo "Error: invalid extension ID '$EXT_ID' (expected 32 lowercase chars a-p)" >&2
  exit 1
fi

if [[ ! -f "$BINARY" ]]; then
  echo "Error: binary not found at $BINARY" >&2
  exit 1
fi

if [[ ! -f "$TEMPLATE_PATH" ]]; then
  echo "Error: manifest template not found at $TEMPLATE_PATH" >&2
  exit 1
fi

resolve_path() {
  if command -v realpath >/dev/null 2>&1; then
    realpath "$1"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$1"
  else
    (cd "$(dirname "$1")" && printf '%s/%s\n' "$(pwd -P)" "$(basename "$1")")
  fi
}

BINARY="$(resolve_path "$BINARY")"
chmod +x "$BINARY"

ESCAPED_BINARY="${BINARY//\\/\\\\}"
ESCAPED_BINARY="${ESCAPED_BINARY//\"/\\\"}"

TEMPLATE_CONTENT="$(<"$TEMPLATE_PATH")"
MANIFEST_CONTENT="${TEMPLATE_CONTENT//__BRIDGE_BINARY_PATH__/$ESCAPED_BINARY}"
MANIFEST_CONTENT="${MANIFEST_CONTENT//__EXTENSION_ID__/$EXT_ID}"

for dir in "${PATHS[@]}"; do
  mkdir -p "$dir"
  printf '%s\n' "$MANIFEST_CONTENT" > "$dir/$MANIFEST_NAME"
  chmod 644 "$dir/$MANIFEST_NAME"
  echo "Installed: $dir/$MANIFEST_NAME"
done

echo ""
echo "Installation complete. Restart Chrome / Chromium / Edge / Brave to apply."
