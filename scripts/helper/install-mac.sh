#!/bin/bash
# Installs the CenterLine KSIS helper on this Mac. It installs what the helper needs,
# asks for the CenterLine address and helper secret once, puts "CenterLine KSIS
# helper" on the Desktop (double-click it to start the helper; close its Terminal
# window to stop it), and starts the helper now. Running this again is safe: it keeps
# .env.local and the KSIS sign-in (.ksis-profile).
#   bash scripts/helper/install-mac.sh
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
NODE="$(command -v node || true)"
if [ -z "$NODE" ]; then echo "Install Node.js LTS from https://nodejs.org, then run this again."; exit 1; fi

# pnpm, the version this project's lockfile was made with, run through npx (which
# comes with Node): newer Node versions no longer include corepack.
PNPM_VERSION=9.12.3
npx --yes "pnpm@$PNPM_VERSION" install --frozen-lockfile --config.confirm-modules-purge=false

# The browser the helper drives, capped at 10 minutes so a stuck download cannot hang
# the installer for good.
echo "Downloading the browser the helper uses..."
"$NODE" node_modules/playwright/cli.js install chromium &
PW=$!
( sleep 600; kill "$PW" 2>/dev/null ) &
WATCH=$!
if ! wait "$PW"; then
  kill "$WATCH" 2>/dev/null || true
  echo "Downloading the browser failed or took more than 10 minutes. Check the internet connection and run this again."
  exit 1
fi
kill "$WATCH" 2>/dev/null || true

if ! grep -q '^APP_URL=' .env.local 2>/dev/null; then
  read -r -p "CenterLine address (for example https://your-centerline.vercel.app): " URL
  read -r -p "KSIS helper secret (KSIS_BOT_SECRET from the CenterLine settings on Vercel): " SECRET
  printf 'APP_URL=%s\nKSIS_BOT_SECRET=%s\n' "${URL%/}" "$SECRET" >> .env.local
fi

# An older install started the helper at log-in (a LaunchAgent). Now it is started from
# the Desktop, so that is removed: one way to start it.
PLIST="$HOME/Library/LaunchAgents/com.centerline.ksis-helper.plist"
if [ -f "$PLIST" ]; then
  launchctl unload "$PLIST" 2>/dev/null || true
  rm -f "$PLIST"
fi

LAUNCHER="$HOME/Desktop/CenterLine KSIS helper.command"
cat > "$LAUNCHER" <<CMD
#!/bin/bash
# Starts the CenterLine KSIS helper. Close this window to stop it.
cd "$ROOT"
exec "$NODE" node_modules/tsx/dist/cli.mjs scripts/ksis-helper.ts
CMD
chmod +x "$LAUNCHER"

open "$LAUNCHER"
echo "Done. The KSIS helper is running in its own Terminal window."
echo "To start it again later, double-click \"CenterLine KSIS helper\" on the Desktop."
echo "The first time it opens KSIS, sign in there once; it remembers you after that."
