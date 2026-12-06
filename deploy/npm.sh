#!/usr/bin/env bash
# This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle (GNU GPL v3 or later).
#
# Install the white list of NPM packages for JavaScript and TypeScript programs (csv-parse, dayjs and lodash, all MIT
# licence) into vendor/npm/node_modules, with npm ci from vendor/npm/package-lock.json: fixed versions checked by their
# integrity hashes, no install scripts. Nothing happens when that lock file has not changed since the last install. No
# root needed: the sandbox mounts the folder read-only as /node_modules. Run by the deploy after npm ci, and by the CI.
#   bash deploy/npm.sh
set -euo pipefail
cd "$(dirname "$0")/../vendor/npm"
SUM=$(sha256sum package-lock.json | cut -d' ' -f1)
if [ -f node_modules/.codelab-lock ] && [ "$(cat node_modules/.codelab-lock)" = "$SUM" ]; then
    exit 0
fi
npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error
echo "$SUM" > node_modules/.codelab-lock
echo "NPM packages installed: $(ls node_modules | grep -v '^\.' | tr '\n' ' ')"
