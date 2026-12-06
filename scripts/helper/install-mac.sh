#!/bin/bash
# Installs the CenterLine KSIS helper on this Mac: it starts at log-in, hidden, and
# opens KSIS whenever CenterLine (the hosted site) asks for grades to be entered.
#   bash scripts/helper/install-mac.sh
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
NODE="$(command -v node || true)"
if [ -z "$NODE" ]; then echo "Install Node.js LTS from https://nodejs.org, then run this again."; exit 1; fi

corepack enable >/dev/null 2>&1 || true
corepack pnpm install --frozen-lockfile
corepack pnpm exec playwright install chromium

if ! grep -q '^APP_URL=' .env.local 2>/dev/null; then
  read -r -p "CenterLine address (for example https://your-centerline.vercel.app): " URL
  read -r -p "KSIS helper secret (KSIS_BOT_SECRET from the CenterLine settings on Vercel): " SECRET
  printf 'APP_URL=%s\nKSIS_BOT_SECRET=%s\n' "${URL%/}" "$SECRET" >> .env.local
fi

mkdir -p .ksis-backups/logs
PLIST="$HOME/Library/LaunchAgents/com.centerline.ksis-helper.plist"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.centerline.ksis-helper</string>
  <key>ProgramArguments</key><array>
    <string>$NODE</string><string>$ROOT/node_modules/tsx/dist/cli.mjs</string><string>$ROOT/scripts/ksis-helper.ts</string>
  </array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$ROOT/.ksis-backups/logs/helper.log</string>
  <key>StandardErrorPath</key><string>$ROOT/.ksis-backups/logs/helper.log</string>
</dict></plist>
PL
launchctl unload "$PLIST" 2>/dev/null || true
launchctl load "$PLIST"
echo "Done. The KSIS helper is running and starts whenever you log in."
