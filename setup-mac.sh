#!/usr/bin/env bash
# Checks and installs what the Night Shift crew needs on a Mac.
# Safe to run more than once. It never asks for or stores a key.
set -uo pipefail
cd "$(dirname "$0")" || exit 1
missing=0
ok()   { printf '  ok    %s\n' "$*"; }
todo() { printf '  TODO  %s\n' "$*"; missing=1; }

[ "$(uname -s)" = Darwin ] || { echo "This script is for macOS."; exit 1; }

echo "1. Basics"
if xcode-select -p >/dev/null 2>&1; then ok "git"; else todo "run: xcode-select --install"; fi
if command -v node >/dev/null 2>&1 &&
   node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)'; then
  ok "node $(node -v)"
else
  todo "install Node.js LTS from https://nodejs.org"
fi
if ! command -v gh >/dev/null 2>&1; then
  todo "install GitHub CLI from https://cli.github.com, then run: gh auth login"
elif gh auth status >/dev/null 2>&1; then
  ok "GitHub sign-in"
else
  todo "run: gh auth login"
fi
if [ "$missing" != 0 ]; then
  echo
  echo "Do the TODO items above, then run this script again."
  exit 1
fi

echo "2. Tirion"
export PATH="$HOME/.local/bin:$PATH"
if ! command -v tirion >/dev/null 2>&1; then
  curl --proto '=https' --proto-redir '=https' -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh
fi
command -v tirion >/dev/null 2>&1 || { echo "Tirion did not install."; exit 1; }
ok "tirion"

echo "3. Omega"
[ -f package.json ] || npm init -y >/dev/null
npm pkg set type=module
npm install --ignore-scripts --no-audit --no-fund @future-agi/omega-core || exit 1
ok "omega-core"

echo "4. App to clean"
mkdir -p work
if [ ! -d work/target/.git ]; then
  git clone https://github.com/Dhayananth13/BharathPulse-AI.git work/target || exit 1
fi
if ! (cd work/target && npm install --ignore-scripts --no-audit --no-fund && npm test); then
  echo "The target app did not install or its tests failed."
  exit 1
fi
[ -f .env ] || cp .env.example .env
ok "target app ready"

echo
echo "Done. Put your keys in .env, open a new terminal in this folder, and run: tirion"
