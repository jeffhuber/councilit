#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="ai.councilit.runner"
PLIST_PATH="$HOME/Library/LaunchAgents/${LABEL}.plist"
LOG_PATH="$HOME/Library/Logs/councilit-runner.log"

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
chmod +x "$ROOT_DIR/scripts/start-runner.sh"

if [ ! -f "$ROOT_DIR/.env.local" ]; then
  echo "Error: $ROOT_DIR/.env.local not found. Pair via 'npx -w @councilit/runner councilit-runner pair <code> --hub https://<your-hub-domain>' and create $ROOT_DIR/.env.local (chmod 600; see .env.example for runner CLI/Ollama settings) first." >&2
  exit 1
fi

case "${ROOT_DIR}${LOG_PATH}" in
  *[\&\<\>\"\']*)
    echo "Error: paths must not contain XML special characters (&, <, >, \", ')." >&2
    exit 1
    ;;
esac

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${ROOT_DIR}/scripts/start-runner.sh</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${ROOT_DIR}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${LOG_PATH}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_PATH}</string>
</dict>
</plist>
EOF
chmod 600 "$PLIST_PATH"

UID_NUM="$(id -u)"
launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
launchctl bootstrap "gui/${UID_NUM}" "$PLIST_PATH"
launchctl kickstart -k "gui/${UID_NUM}/${LABEL}"

echo "Installed and started ${LABEL} (${PLIST_PATH})"
echo "Logs: ${LOG_PATH}"
