# Trikly

A modern, fullscreen terminal coding agent (TUI) that orchestrates **`agy`** (Antigravity), **`claude`** (Claude Code), and **`codex`** (ChatGPT/Codex) in a single purple-themed workspace built with TypeScript, Node.js, and Ink.

## Key Features

- **Multi-CLI Auto-Detection & Streaming Router:** Automatically probes `agy`, `claude`, and `codex` in your `PATH`, streams output line-by-line without freezing the TUI, and supports clean `Ctrl+C` cancellation (`AbortController`).
- **Auto-Failover & `/handoff`:** Automatically fails over to the next available CLI on errors, timeouts, or rate-limit/quota responses. Use `/handoff <provider>` to pass a compact summary of the active plan, touched files, and recent turns to another CLI seamlessly.
- **Fullscreen Purple TUI & Pixel-Art Mascot:** Runs in the terminal alternate screen buffer (`\x1b[?1049h`) with clean teardown on exit, featuring a symmetrical kawaii purple octopus mascot animated across `idle`, `thinking`, `approval`, `success`, and `error` states. The hero banner collapses into a slim live status bar on your first prompt.
- **Atomic Checkpoints & `/undo`:** Automatically snapshots the original pre-turn state of every edited file under `.trikly/checkpoints/` (never touching `.git/`). `/undo` atomically restores all files from the last turn; `/undo <id>` restores any specific checkpoint.
- **Specialized Sub-Agents:** Orchestrate focused roles directly from chat:
  - `/plan <goal>` — read-only planner that writes a structured step-by-step plan into session memory.
  - `/code [instruction]` — coder role with `[y/N]` approval gates and automatic pre-edit checkpoints.
  - `/review [note]` — read-only + verification reviewer that inspects diffs and flags bugs or regressions.
- **Skill Loader with Security Audit:** Manage local skills in `.trikly/skills/<name>/` (`SKILL.md` or `skill.json`) or shallow-clone from GitHub via `/skill add <owner/repo>`. Every installed skill undergoes a static security audit (flagging `rm -rf`, `curl/wget | sh`, `.env`/key reads, and `eval`/`base64` obfuscation) before activation approval.
- **Project Memory (`TRIKLY.md`):** Run `/init` to generate a clean `TRIKLY.md` documenting stack, scripts, folder layout, and agent rules. Automatically injected into agent and sub-agent prompts whenever present.
- **Auto-Build / Auto-Test Loop (`/fix`):** Runs your build/test command (auto-detected from `package.json` if omitted), feeds failures to the `coder` role with approval gates and checkpoints, and retries up to 3 times.
- **Arena Mode (`/arena`):** Runs the same read-only proposal prompt across all detected CLIs in parallel (`Promise.allSettled`), prints a side-by-side comparison with timings and summaries, and lets you promote the winner via `/arena pick <provider|1|2|3>`.
- **Git Worktree Sandboxes (`/sandbox`):** Executes risky refactors inside an isolated ephemeral git worktree (`.trikly/sandboxes/<id>/`), keeping your main working tree untouched until you run `/sandbox apply <id>` (with automatic checkpoint) or `/sandbox drop <id>`.
- **`@file` Context Pinning (`/context`):** Mention `@path/to/file` directly in any prompt to attach live file contents (binary/oversized guarded). Inspect pinned files, `TRIKLY.md`, active plan, active skills, and estimated token usage with `/context`.
- **Native Git Helpers (`/diff` & `/commit`):** View formatted colored `git diff` inline and generate concise Conventional Commit messages with `[y/N]` confirmation.

## Requirements

- Node.js 18+ (tested on Node 24)
- One or more supported CLIs available in `PATH`: `agy`, `claude`, or `codex` (local commands work even without a CLI installed)

## Installation

Choose any of the three supported installation methods:

### 1. From npm

```bash
npm install -g trikly
```

### 2. Directly from GitHub

```bash
npm install -g github:riccardocorti01/trikly
```

Or clone locally and link it:

```bash
git clone https://github.com/riccardocorti01/trikly.git
cd trikly
npm install
npm run build
npm link
```

### 3. One-line installer (`install.sh`)

```bash
curl -fsSL https://raw.githubusercontent.com/riccardocorti01/trikly/main/install.sh | bash
```

> Override the repository URL or install location with `TRIKLY_REPO_URL` and `TRIKLY_DIR` (defaults to `~/.trikly-cli`).

## Quick Start

Launch `trikly` inside any project directory:

```bash
trikly

# Optional flags
trikly --provider claude
trikly --auto
```

## Slash Commands

| Command | Description |
| --- | --- |
| `/init` | Inspect repo & `package.json` and generate `TRIKLY.md` project memory |
| `/doctor` | Run full environment diagnostics (Node, npm, CLIs, git, `TRIKLY.md`, checkpoints, skills) |
| `/providers` | Detect and show status, path, and version for `agy`, `claude`, and `codex` |
| `/use <agy\|claude\|codex\|auto>` | Switch the active CLI provider or re-enable auto routing |
| `/handoff <provider> [note]` | Transfer compact session context to another provider and continue |
| `/plan <goal>` | Read-only `[planner]` role — saves a step-by-step plan in session |
| `/code [instruction]` | `[coder]` role — applies edits with `[y/N]` gate and checkpoints |
| `/review [note]` | Read-only + verify `[reviewer]` role — checks diffs for bugs/regressions |
| `/arena <task>` | Run the same read-only prompt in parallel across all available CLIs |
| `/arena pick <cli\|1\|2\|3>` | Promote the winning `/arena` proposal to active plan |
| `/sandbox <task>` | Run `[coder]` inside an isolated ephemeral git worktree |
| `/sandbox list\|apply\|drop` | List, apply (with checkpoint), or remove git worktree sandboxes |
| `/context [clear]` | Show active context (`@file`, `TRIKLY.md`, plan, skills, est. tokens) |
| `/fix [command]` | Auto-run build/test, patch failures via `[coder]`, and re-verify (max 3x) |
| `/diff` | Display formatted `git diff` (working tree, staged, or last edit) |
| `/commit` | Draft a Conventional Commit message from git diff and commit on `[y/N]` |
| `/checkpoints` | List saved atomic pre-edit checkpoints |
| `/undo [id]` | Atomically restore the last turn (or a specific checkpoint ID) |
| `/skill list` | List installed skills and active state |
| `/skill use <name>` | Activate a local skill for subsequent turns |
| `/skill off <name>` | Deactivate a skill |
| `/skill add <owner/repo\|url>` | Shallow-clone a GitHub skill with static security audit |
| `/clear` | Clear the feed and return to the welcome hero |
| `/help` | Show all commands inside the TUI |
| `/exit` | Save session state and exit cleanly |

## CLI Flags

- `--auto` — Auto-approve edits, shell commands, and commit/skill prompts
- `--provider <agy|claude|codex|auto>` — Set initial provider selection
- `-v`, `--version` — Print version
- `-h`, `--help` — Print usage information

## Environment Overrides & Reliability Notes

- **Large Prompts (`>32 KB`):** Automatically avoids OS `E2BIG` argument limits on multi-thousand-line prompts (threshold overridable via `TRIKLY_MAX_ARGV_BYTES`):
  - For **`agy`**, writes the full prompt to a temporary file in `.trikly/tmp/` (auto-deleted as soon as the child process closes) and passes a short file-read instruction via `-p`.
  - For **`claude`** and **`codex`**, streams the full prompt via `stdin`.
- **Sliding Inactivity Timeout:** Defaults to **`300s`** (`300000` ms, configurable via `TRIKLY_TIMEOUT_MS`) and resets on every received `stdout`/`stderr` chunk so long active tasks never time out prematurely.
- **Disable Auto-Failover:** Set `TRIKLY_NO_FALLBACK=1` to keep execution strictly on the selected provider (useful for testing or debugging a single CLI).
- **Debug Logging:** Every invocation logs command, args, `cwd`, exit code, signal, transport, prompt size, and `stdout`/`stderr` head/tail to `.trikly/debug.log` (also mirrored to `stderr` with `TRIKLY_DEBUG=1`).
- **Custom CLI Arguments:** Override default flags using JSON arrays (or whitespace-separated args) with optional `{{prompt}}` placeholder:
  - `TRIKLY_AGY_ARGS`
  - `TRIKLY_CLAUDE_ARGS`
  - `TRIKLY_CODEX_ARGS`

## License

MIT
