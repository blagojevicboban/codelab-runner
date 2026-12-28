#!/usr/bin/env bash
# This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle (GNU GPL v3 or later).
#
# Install a headless Chromium for the checks of WebLab (POST /weblab/probe), about 310 MB: playwright-core (Apache 2.0)
# into vendor/chromium/node_modules with npm ci from its lock file, and the Chromium of that Playwright version into
# vendor/chromium/browsers. Nothing happens when the lock file has not changed since the last install. Optional; the
# deploy only updates it where it is installed. No root needed, except once for the libraries of the system:
#   sudo npx playwright-core@<version> install-deps chromium-headless-shell
#   bash deploy/chromium.sh
set -euo pipefail
cd "$(dirname "$0")/../vendor/chromium"
SUM=$(sha256sum package-lock.json | cut -d' ' -f1)
if [ "$(cat browsers/.codelab-lock 2>/dev/null)" = "$SUM" ] && [ -f node_modules/playwright-core/package.json ]; then
    exit 0
fi
npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error
PLAYWRIGHT_BROWSERS_PATH="$PWD/browsers" node node_modules/playwright-core/cli.js install chromium-headless-shell | grep -v '%' || true
SHELL_BIN=$(ls -d browsers/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell | tail -1)
MISSING=$(ldd "$SHELL_BIN" | awk '/not found/ {print $1}' | tr '\n' ' ')
if [ -n "$MISSING" ]; then
    echo "Chromium needs libraries of the system: $MISSING(see the top of deploy/chromium.sh)" >&2
    exit 1
fi
echo "$SUM" > browsers/.codelab-lock
echo "$("$SHELL_BIN" --version) installed"
