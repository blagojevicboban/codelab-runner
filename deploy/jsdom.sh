#!/usr/bin/env bash
# This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle (GNU GPL v3 or later).
#
# Install jsdom (MIT licence) for the grading of HTML/CSS/JS answers (lang web) into vendor/jsdom/node_modules, with
# npm ci from vendor/jsdom/package-lock.json: fixed versions checked by their integrity hashes, no install scripts.
# Nothing happens when that lock file has not changed since the last install. No root needed: the sandbox mounts the
# folder read-only. Run by the deploy after npm ci, and by the CI.
#   bash deploy/jsdom.sh
set -euo pipefail
cd "$(dirname "$0")/../vendor/jsdom"
SUM=$(sha256sum package-lock.json | cut -d' ' -f1)
if [ -f node_modules/jsdom/package.json ] && [ "$(cat node_modules/.codelab-lock 2>/dev/null)" = "$SUM" ]; then
    exit 0
fi
npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error
echo "$SUM" > node_modules/.codelab-lock
echo "jsdom $(node -p "require('./node_modules/jsdom/package.json').version") installed"
