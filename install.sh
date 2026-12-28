#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${TRIKLY_REPO_URL:-https://github.com/<riccardocorti01>/trikly.git}"
INSTALL_DIR="${TRIKLY_DIR:-$HOME/.trikly-cli}"

info() {
  printf '\033[35m[trikly]\033[0m %s\n' "$1"
}

fail() {
  printf '\033[31m[trikly]\033[0m %s\n' "$1" >&2
  exit 1
}

command -v git >/dev/null 2>&1 || fail "git is required but was not found in PATH."
command -v node >/dev/null 2>&1 || fail "Node.js (>=18) is required but was not found in PATH."
command -v npm >/dev/null 2>&1 || fail "npm is required but was not found in PATH."

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [[ ! "$NODE_MAJOR" =~ ^[0-9]+$ ]] || [[ "$NODE_MAJOR" -lt 18 ]]; then
  fail "Node.js >=18 is required (found $(node -v))."
fi

if [[ -d "$INSTALL_DIR/.git" ]]; then
  info "Updating existing installation in $INSTALL_DIR..."
  git -C "$INSTALL_DIR" pull --ff-only
else
  info "Cloning $REPO_URL into $INSTALL_DIR..."
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

info "Installing dependencies, building, and linking globally..."
cd "$INSTALL_DIR"
npm install
npm run build
npm link

info "Done! Launch trikly from any project directory:"
printf '\n  trikly\n  trikly --provider claude\n  trikly --auto\n\n'
