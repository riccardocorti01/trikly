#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${TRIKLY_REPO_URL:-https://github.com/riccardocorti01/trikly.git}"
INSTALL_DIR="${TRIKLY_DIR:-$HOME/.trikly-cli}"
CREATED_DIR=0
UPDATING_EXISTING=0
PREV_HEAD=""

info() {
  printf '\033[35m[trikly]\033[0m %s\n' "$1"
}

warn() {
  printf '\033[33m[trikly]\033[0m %s\n' "$1" >&2
}

fail() {
  printf '\033[31m[trikly]\033[0m %s\n' "$1" >&2
  exit 1
}

cleanup_on_error() {
  local exit_code=$?
  if [[ "$UPDATING_EXISTING" -eq 1 && -n "$PREV_HEAD" && -d "$INSTALL_DIR/.git" ]]; then
    warn "Upgrade failed; rolling back $INSTALL_DIR to previous commit $PREV_HEAD..."
    git -C "$INSTALL_DIR" reset --hard "$PREV_HEAD" >/dev/null 2>&1 || true
  elif [[ "$CREATED_DIR" -eq 1 && -d "$INSTALL_DIR" ]]; then
    warn "Installation failed; cleaning up partial directory $INSTALL_DIR..."
    rm -rf -- "$INSTALL_DIR"
  fi
  exit "$exit_code"
}

trap cleanup_on_error ERR

OS_NAME="$(uname -s 2>/dev/null || echo unknown)"
case "$OS_NAME" in
  Darwin|Linux)
    ;;
  MINGW*|MSYS*|CYGWIN*)
    warn "Detected $OS_NAME. Trikly's installer targets macOS and Linux; if npm link fails, consider running inside WSL or installing via 'npm install -g github:riccardocorti01/trikly'."
    ;;
  *)
    warn "Unrecognized OS ($OS_NAME). Proceeding anyway."
    ;;
esac

command -v git >/dev/null 2>&1 || fail "git is required but was not found in PATH."
command -v node >/dev/null 2>&1 || fail "Node.js (>=18) is required but was not found in PATH."
command -v npm >/dev/null 2>&1 || fail "npm is required but was not found in PATH."

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [[ ! "$NODE_MAJOR" =~ ^[0-9]+$ ]] || [[ "$NODE_MAJOR" -lt 18 ]]; then
  fail "Node.js >=18 is required (found $(node -v 2>/dev/null || echo unknown))."
fi

if [[ -d "$INSTALL_DIR/.git" ]]; then
  info "Updating existing installation in $INSTALL_DIR..."
  if [[ -n "$(git -C "$INSTALL_DIR" status --porcelain)" ]]; then
    fail "Existing installation at '$INSTALL_DIR' has uncommitted local changes. Commit, stash, or remove '$INSTALL_DIR' and re-run."
  fi
  LOCAL_COMMITS="$(git -C "$INSTALL_DIR" rev-list --count '@{u}..HEAD' 2>/dev/null || echo 0)"
  if [[ "$LOCAL_COMMITS" =~ ^[0-9]+$ && "$LOCAL_COMMITS" -gt 0 ]]; then
    fail "Existing installation at '$INSTALL_DIR' has $LOCAL_COMMITS unpushed local commit(s). Refusing to overwrite local commits."
  fi
  PREV_HEAD="$(git -C "$INSTALL_DIR" rev-parse HEAD 2>/dev/null || true)"
  UPDATING_EXISTING=1
  DEFAULT_BRANCH="$(git -C "$INSTALL_DIR" symbolic-ref --short HEAD 2>/dev/null || echo main)"
  if [[ "$(git -C "$INSTALL_DIR" rev-parse --is-shallow-repository 2>/dev/null || echo false)" == "true" ]]; then
    git -C "$INSTALL_DIR" fetch --depth 1 origin "$DEFAULT_BRANCH"
    git -C "$INSTALL_DIR" reset --hard FETCH_HEAD
  else
    if ! git -C "$INSTALL_DIR" pull --ff-only origin "$DEFAULT_BRANCH"; then
      fail "Could not fast-forward '$INSTALL_DIR' (diverged history). Clean or remove '$INSTALL_DIR' and re-run."
    fi
  fi
elif [[ -e "$INSTALL_DIR" ]]; then
  if [[ -d "$INSTALL_DIR" && -z "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]]; then
    info "Cloning $REPO_URL into existing empty directory $INSTALL_DIR..."
    # Do NOT set CREATED_DIR=1 so a failed install never deletes a pre-existing user directory.
    git clone --depth 1 -- "$REPO_URL" "$INSTALL_DIR"
  else
    fail "Target path '$INSTALL_DIR' already exists and is not a Trikly git repository. Set TRIKLY_DIR to a different path or remove it first."
  fi
else
  info "Cloning $REPO_URL into $INSTALL_DIR..."
  CREATED_DIR=1
  mkdir -p -- "$(dirname "$INSTALL_DIR")"
  git clone --depth 1 -- "$REPO_URL" "$INSTALL_DIR"
fi

info "Installing dependencies, building, and linking globally..."
cd -- "$INSTALL_DIR"

if [[ -f "package-lock.json" ]]; then
  npm ci --no-audit --no-fund || npm install --no-audit --no-fund
else
  npm install --no-audit --no-fund
fi

npm run build

if ! npm link; then
  fail "Failed to link 'trikly' globally via 'npm link'. Check permissions on your global npm prefix ($(npm prefix -g 2>/dev/null || echo unknown)) or configure a user-writable prefix."
fi

CREATED_DIR=0
UPDATING_EXISTING=0
trap - ERR

if ! command -v trikly >/dev/null 2>&1; then
  NPM_GLOBAL_BIN="$(npm prefix -g 2>/dev/null || true)/bin"
  warn "'trikly' was linked, but it is not currently in your PATH."
  warn "Add '$NPM_GLOBAL_BIN' to your shell PATH (e.g. ~/.zshrc or ~/.bashrc)."
fi

info "Done! Launch trikly from any project directory:"
printf '\n  trikly\n  trikly --provider claude\n  trikly --auto\n\n'
