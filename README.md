# Trikly

[![License](https://img.shields.io/badge/License-Apache_2.0-purple.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](package.json)

A fullscreen terminal coding agent (TUI) that orchestrates **`agy`** (Antigravity), **`claude`** (Claude Code), and **`codex`** (ChatGPT/Codex) in a single purple-themed workspace built with TypeScript, Node.js, and Ink.

## Key Features

- **Multi-CLI Auto-Detection & Streaming Router:** Automatically probes `agy`, `claude`, and `codex` in your `PATH`, streams output line-by-line without freezing the TUI, and supports clean `Ctrl+C` / `Esc` cancellation via `AbortController`.
- **Auto-Failover & `/handoff`:** Automatically fails over to the next available CLI on errors, timeouts, or rate-limit/quota responses. Use `/handoff <provider> [note]` to transfer a compact summary of the active plan, touched files, and recent turns to another CLI.
- **Fullscreen Purple TUI & Pixel-Art Octopus Mascot:** Runs in the terminal alternate screen buffer (`\x1b[?1049h`) with clean teardown on exit, featuring a symmetrical kawaii purple octopus mascot animated across `idle`, `thinking`, `approval`, `success`, and `error` states. The hero banner collapses into a slim live status bar on your first prompt.
- **Granular Permission Modes & Hooks:** Cycle through `manual`, `acceptEdits`, `plan` (read-only), and `auto` modes at any time with `Shift+Tab` or `/permissions`. Configure project-level `allow`/`ask`/`deny` rules in `.trikly/settings.json` and `PreToolUse` / `PostToolUse` / `Stop` shell hooks in `.trikly/hooks.json`.
- **Atomic Checkpoints & `/undo`:** Automatically snapshots the original pre-turn state of every edited file under `.trikly/checkpoints/` (never modifying `.git/`). `/undo` atomically restores all files from the last turn; `/undo <id>` restores a specific checkpoint.
- **Specialized Sub-Agents:**
  - `/plan <goal>` — read-only planner that saves a structured step-by-step plan in session memory.
  - `/code [instruction]` — coder role with approval gates and automatic pre-edit checkpoints.
  - `/review [note]` — read-only + verification reviewer that inspects diffs and flags bugs or regressions.
- **Skill Loader with Static Security Audit:** Manage local skills in `.trikly/skills/<name>/` (`SKILL.md` or `skill.json`) or shallow-clone from GitHub via `/skill add <owner/repo>`. Every installed skill is scanned for destructive commands, `curl/wget | sh`, secret/env reads, and `eval`/`base64` obfuscation before activation.
- **Project Memory (`TRIKLY.md`):** Run `/init` to inspect your repository and generate `TRIKLY.md` documenting stack, scripts, folder layout, and agent rules. Automatically injected into prompts when present.
- **Auto-Build / Auto-Test Loop (`/fix`):** Runs your build/test command (auto-detected from `package.json` if omitted), feeds failures to the `coder` role with approval gates and checkpoints, and retries up to 3 times.
- **Arena Mode (`/arena`):** Runs the same read-only proposal prompt across all detected CLIs in parallel (`Promise.allSettled`), compares timings and summaries side by side, and lets you promote the winner with `/arena pick <provider|1|2|3>`.
- **Git Worktree Sandboxes (`/sandbox`):** Executes refactors inside an isolated ephemeral git worktree (`.trikly/sandboxes/<id>/`), keeping your main working tree untouched until you run `/sandbox apply <id>` (with automatic checkpoint) or `/sandbox drop <id>`.
- **`@file` Context Pinning & Session Management:** Mention `@path/to/file` in any prompt to attach live file contents (binary/oversized guarded). Inspect active context with `/context`, compact history with `/compact`, start fresh with `/new`, or restore past sessions with `/resume`.
- **Direct Shell Shortcut (`!<cmd>`):** Prefix any prompt with `!` (e.g., `!git status`) to run a local shell command directly inside the feed.
- **Native Git Helpers (`/diff` & `/commit`):** View colored `git diff` inline and draft Conventional Commit messages with `[y/N]` confirmation.
- **Multi-Language UI (`/language`):** Switch the interface and assistant response language between English (`en`), Italian (`it`), French (`fr`), German (`de`), and Simplified Chinese (`zh`).

## Supported AI Providers

Trikly orchestrates locally installed CLI agents rather than calling raw HTTP APIs directly:

| Provider | Binary | Notes |
| --- | --- | --- |
| Antigravity | `agy` | Headless CLI (`agy -p`); guards against accidentally launching the desktop GUI IDE launcher |
| Claude Code | `claude` | Invoked non-interactively via `claude -p --output-format text` |
| ChatGPT / Codex | `codex` | Invoked via `codex exec --skip-git-repo-check --color never` |

> Local commands (`/init`, `/doctor`, `/diff`, `/checkpoints`, `/undo`, `/context`, `/permissions`, `/hooks`, `/skill`, `/language`, `!<cmd>`) work even if no provider CLI is installed yet.

## Requirements

- **Node.js** >= 18 (tested on Node.js 22)
- **npm** and **git**
- **macOS or Linux** (primary targets; on Windows, WSL is recommended)
- At least one supported provider CLI (`agy`, `claude`, or `codex`) installed, authenticated, and available in `PATH`

## Installation

### 1. Directly from GitHub (npm)

```bash
npm install -g github:riccardocorti01/trikly
```

### 2. One-line installer (`install.sh`, macOS / Linux)

```bash
curl -fsSL https://raw.githubusercontent.com/riccardocorti01/trikly/main/install.sh | bash
```

You can override the clone URL or install directory with `TRIKLY_REPO_URL` and `TRIKLY_DIR` (defaults to `~/.trikly-cli`).

### 3. Clone and link locally (for development)

```bash
git clone https://github.com/riccardocorti01/trikly.git
cd trikly
npm ci
npm run build
npm link
```

## Quick Start

Run `trikly` inside any project directory:

```bash
# Launch with automatic provider routing
trikly

# Start with a specific provider
trikly --provider claude

# Start in auto-approve mode (still enforces built-in safety guards)
trikly --auto
```

Example interactive workflow inside the TUI:

```text
/init                           # Generate TRIKLY.md for this repository
/plan add input validation      # Read-only plan saved to session
/code                           # Execute the plan with [y/N] diff approvals
/fix                            # Run build/test loop and fix failures
/review                         # Inspect current diff for bugs/regressions
/commit                         # Draft a Conventional Commit message and confirm
```

## CLI Options

| Flag | Description |
| --- | --- |
| `--auto` | Start in `auto` permission mode (auto-approves standard edits, commands, and commits while still enforcing hard safety guards) |
| `--provider <agy\|claude\|codex\|auto>` | Set the initial provider selection (also accepts `--provider=<name>`) |
| `-v`, `--version` | Print the installed Trikly version and exit |
| `-h`, `--help` | Print CLI usage information and exit |

## Slash Commands & Shortcuts

| Command / Shortcut | Description |
| --- | --- |
| `/init` | Inspect the repository and generate `TRIKLY.md` project memory |
| `/doctor` | Run environment diagnostics (Node, npm, CLIs, git, `TRIKLY.md`, checkpoints, skills) |
| `/providers` | Detect and display status, path, and version for `agy`, `claude`, and `codex` |
| `/use <agy\|claude\|codex\|auto>` | Switch the active CLI provider or re-enable auto routing |
| `/language [en\|it\|fr\|de\|zh]` | Open the interactive language picker or set the UI language directly |
| `/permissions [manual\|acceptEdits\|plan\|auto]` | View or change the active permission mode |
| `/hooks` | Display configured lifecycle hooks from `.trikly/hooks.json` |
| `/handoff <provider> [note]` | Transfer compact session context to another provider and continue |
| `/plan <goal>` | Read-only `[planner]` role — writes a step-by-step plan into session memory |
| `/code [instruction]` | `[coder]` role — applies edits with approval gates and checkpoints |
| `/review [note]` | Read-only + verification `[reviewer]` role — inspects diffs for bugs/regressions |
| `/arena <task>` | Run the same read-only prompt in parallel across all connected CLIs |
| `/arena pick <cli\|1\|2\|3>` | Promote the winning `/arena` proposal to the active plan |
| `/sandbox <task>` | Run `[coder]` inside an isolated ephemeral git worktree |
| `/sandbox list\|apply\|drop [id]` | List, apply (with checkpoint), or remove git worktree sandboxes |
| `/context [clear]` | Show active context (`@file`, `TRIKLY.md`, plan, skills, est. tokens) or clear pinned files |
| `/fix [command]` | Auto-run build/test, patch failures via `[coder]`, and re-verify (up to 3 attempts) |
| `/diff` | Display formatted `git diff` (working tree, staged, or last edit snapshot) |
| `/commit` | Draft a Conventional Commit message from `git diff` and commit on `[y/N]` |
| `/checkpoints` | List saved atomic pre-edit checkpoints |
| `/trace` | Show the full step-by-step trace of the last agent turn |
| `/undo [id]` | Atomically restore the last turn (or a specific checkpoint ID) |
| `/skill list\|use\|off\|add` | Manage local skills or shallow-clone and audit a GitHub skill |
| `/new` | Archive current session and start a clean session |
| `/compact` | Summarize and compact session conversation history |
| `/resume [id]` | List or reload previously saved sessions from `.trikly/sessions/` |
| `/clear` | Clear the feed and start a fresh session |
| `/help` | Show all slash commands inside the TUI |
| `/exit` (or `/quit`) | Save session state and exit cleanly |
| `!<command>` | Run a shell command directly in the current workspace |
| `Shift+Tab` | Cycle permission modes (`manual` → `acceptEdits` → `plan` → `auto`) |
| `Esc` / `Ctrl+C` | Cancel the active turn or approval prompt (`Ctrl+C` when idle exits) |

## Configuration & Environment Variables

### Project & Global Files

- `TRIKLY.md` — Project memory loaded into prompts (generated via `/init`).
- `.trikly/settings.json` — Optional project permission rules (`allow`, `ask`, `deny`) and project-local `locale`.
- `.trikly/hooks.json` — Optional lifecycle hooks (`PreToolUse`, `PostToolUse`, `Stop`). A `PreToolUse` hook exiting with code `2` blocks the tool call.
- `~/.trikly/config.json` — Global user settings (such as saved `locale`).

Example `.trikly/settings.json`:

```json
{
  "permissions": {
    "allow": ["run_command:npm test"],
    "ask": ["apply_edit:package.json"],
    "deny": ["run_command:git push*"]
  }
}
```

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `TRIKLY_TIMEOUT_MS` | `300000` (5 min) | Sliding inactivity timeout per provider invocation (resets on each stdout/stderr chunk) |
| `TRIKLY_MAX_ARGV_BYTES` | `32768` (32 KB) | Threshold above which prompts switch to stdin (`claude`, `codex`) or a temporary file (`agy`) |
| `TRIKLY_NO_FALLBACK` | unset | Set to `1` or `true` to disable automatic failover to other providers |
| `TRIKLY_DEBUG` | unset | Set to `1` to mirror redacted debug logs to `stderr` (always written to `.trikly/debug.log`) |
| `TRIKLY_INHERIT_SECRETS` | unset | Set to `1` or `true` to disable credential env-var scrubbing for `run_command` and hooks |
| `TRIKLY_ALLOW_GUI_AGY` | unset | Set to `1` to bypass the desktop GUI IDE launcher guard for `agy` |
| `TRIKLY_AGY_ARGS` / `TRIKLY_CLAUDE_ARGS` / `TRIKLY_CODEX_ARGS` | unset | Custom CLI arguments as a JSON string array or space-separated string (supports `{{prompt}}`) |

## Security Notes

- **Workspace Containment:** File reads, edits, context pinning, checkpoints, and sandbox applies enforce canonical `realpath` checks so neither `..` traversal nor symlinks can escape the working directory.
- **Approval Gates & Hard Guards:** By default (`manual` mode), all file edits and shell commands require interactive `[y/N]` confirmation. Even in `auto` mode, destructive shell patterns (`rm -rf`, `curl/wget | sh`, `git push --force`, `mkfs`, `dd`) and edits to sensitive files (`.git/`, `.env*`, `.trikly/settings.json`, `.trikly/hooks.json`, `.npmrc`, `*.pem`, `*.key`, SSH keys) are blocked; in `acceptEdits` mode, sensitive file edits still require explicit approval.
- **Credential Scrubbing:** `run_command` and lifecycle hooks strip common API keys, tokens, and secret environment variables from child processes by default (override with `TRIKLY_INHERIT_SECRETS=1` if a test suite requires them).
- **Redacted Debug Logs:** Debug logs written to `.trikly/debug.log` (mode `0600`) automatically redact common API keys, tokens, and PEM private keys.
- **Untrusted Repositories:** Be cautious before running `/fix` or enabling `.trikly/hooks.json` in untrusted repositories, as those execute repository-defined scripts or hook commands.

See [SECURITY.md](SECURITY.md) for the full security policy and vulnerability reporting instructions.

## Troubleshooting

- **No CLI detected:** Run `/doctor` or `/providers` inside Trikly to see which binaries were found in `PATH`. Ensure `agy`, `claude`, or `codex` is installed and authenticated.
- **`agy` blocked as GUI IDE launcher:** If `agy` resolves to an Antigravity desktop `.app` bundle, Trikly refuses to spawn it to avoid opening GUI windows. Install the headless CLI, switch via `/use claude` or `/use codex`, or override with `TRIKLY_AGY_ARGS`.
- **`trikly` not found after `install.sh`:** Ensure your global npm bin directory (`$(npm prefix -g)/bin`) is included in your shell `PATH`.
- **Inspecting provider failures:** Check `.trikly/debug.log` or run with `TRIKLY_DEBUG=1 trikly`.

## Contributing

Trikly is a personal open-source project maintained by Riccardo Corti (`riccardocorti01`). Bug reports, documentation improvements, and well-scoped pull requests are welcome — please read [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) before opening a PR.

## License

Licensed under the **Apache License, Version 2.0**. See [LICENSE](LICENSE) and [NOTICE](NOTICE) for details.
