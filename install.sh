#!/usr/bin/env bash
# Install workbuddy-pi-mcp on macOS / Linux.
set -euo pipefail

SERVER_JS="$(cd "$(dirname "$0")" && pwd)/server.js"

command -v node >/dev/null 2>&1 || { echo "Node.js 20+ required" >&2; exit 1; }
command -v npm  >/dev/null 2>&1 || { echo "npm not found" >&2; exit 1; }
[ -f "$SERVER_JS" ] || { echo "server.js not found: $SERVER_JS" >&2; exit 1; }

NODE_BIN="$(command -v node)"
NODE_MAJOR="$($NODE_BIN -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || { echo "Node.js 20+ required (current $NODE_MAJOR)" >&2; exit 1; }

if ! command -v pi >/dev/null 2>&1 || ! pi --version 2>/dev/null | grep -qE '^[1-9]\.'; then
  echo "Installing @earendil-works/pi-coding-agent ..."
  npm uninstall -g @mariozechner/pi-coding-agent >/dev/null 2>&1 || true
  npm i -g @earendil-works/pi-coding-agent
fi

echo "Installing Pi extension pi-codebuddy-oauth ..."
pi install npm:@tychenjiajun/pi-codebuddy-oauth

KEY="${CODEBUDDY_API_KEY:-}"
if [ -z "$KEY" ]; then
  read -r -p "CODEBUDDY_API_KEY (ck_...): " KEY
fi
if [ -n "$KEY" ]; then
  mkdir -p "$HOME/.config/pi-mcp"
  printf '%s' "$KEY" > "$HOME/.config/pi-mcp/key"
  chmod 600 "$HOME/.config/pi-mcp/key"
  echo "Key saved to ~/.config/pi-mcp/key"
fi

NODE_BIN="$NODE_BIN" SERVER_JS="$SERVER_JS" "$NODE_BIN" -e '
const fs = require("fs"), path = require("path"), os = require("os");
const p = path.join(os.homedir(), ".workbuddy", "mcp.json");
fs.mkdirSync(path.dirname(p), { recursive: true });
let cfg = { mcpServers: {} };
try { cfg = JSON.parse(fs.readFileSync(p, "utf8")); } catch (_) {}
cfg.mcpServers = cfg.mcpServers || {};
cfg.mcpServers["pi-agent"] = { command: process.env.NODE_BIN, args: [process.env.SERVER_JS] };
fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n");
console.log("Updated " + p + " -> mcpServers.pi-agent");
'

cat <<'EOT'

Done. Next:
  1. Open the MCP connector page in your client and trust/enable "pi-agent".
  2. Restart the client if it was already running.
  3. Ask: 用 pi_run 跑一句 echo pi-tool-works
EOT
