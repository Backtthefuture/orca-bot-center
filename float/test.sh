#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR"

echo "==> Running core and native bridge tests..."
node --test tests/*.test.mjs

echo "==> Verifying Swift build..."
./build.sh

test -x "$ROOT_DIR/dist/Bot指挥台小窗.app/Contents/MacOS/BotCommandCenterFloat"
test -f "$ROOT_DIR/dist/Bot指挥台小窗.app/Contents/Resources/web/index.html"
test -f "$ROOT_DIR/dist/Bot指挥台小窗.app/Contents/Resources/web/core.mjs"
test -f "$ROOT_DIR/dist/Bot指挥台小窗.app/Contents/Resources/web/membership.mjs"
echo "==> All checks passed."
