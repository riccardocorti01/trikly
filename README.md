# Trikly

> **AI Coding Agent with native multi-agent capabilities** — orchestrating your locally authenticated `agy` (Antigravity), `claude` (Claude Code), and `codex` (OpenAI Codex) CLIs from a fast, minimal purple terminal UI.

https://github.com/user-attachments/assets/b8d5fc39-0ca5-4fa5-8022-40677fa322d9

[![License](https://img.shields.io/badge/license-Apache--2.0-purple.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org)

---

## Why Trikly?

Trikly is not just a wrapper around external CLIs. It provides a **UI-independent coding engine** (`trikly/engine`) that analyzes repositories, plans tasks with dependency graphs, controls every filesystem mutation through a validated `PatchEngine` and atomic `CheckpointManager`, verifies builds/tests automatically, and runs independent read-only reviews — all while reusing your existing authenticated local CLIs with **zero mandatory API keys**.

### Key Features

- **Zero-Key Local CLI Reuse** — Auto-detects `agy`, `claude`, and `codex` in your `PATH` and reuses their existing authenticated sessions with streaming output, failover, and `/handoff`.
- **Structured Coding Workflow (`/workflow`)** — Full bounded pipeline:
  `ANALYZE → PLAN → APPROVAL → EXECUTE → VERIFY → FIX → VERIFY → REVIEW → REPORT`.
- **Native Repository Intelligence (`RepoAnalyzer`)** — Detects languages, frameworks, manifests, scripts, module import graphs, and Git status (Node/TS, Python, Rust, Go, Java) without running repository code.
- **Controlled File Mutations (`PatchEngine` & `CheckpointManager v2`)** — Supports `create_file`, `edit_file` (multi-hunk), `delete_file`, `rename_file`, and `apply_patch` with pre-write validation, concurrency conflict checks, binary preservation, rollback, and `/undo` conflict protection.
- **Automated Verification (`/verify` & `/fix`)** — Auto-detects `typecheck`, `test`, `build`, and `lint` commands with timeouts, output caps, `AbortSignal` cancellation, and static safety checks on script bodies.
- **Security by Default** — Workspace Trust (`/trust`) with SHA-256 integrity checks on `.trikly/hooks.json` and `.trikly/settings.json`, `trikly-managed` read-only provider flags, symlink/path-traversal protection, sensitive file blocking (`.env`, SSH keys, `.kube/config`, etc.), and automatic secret redaction.
- **Native Multi-Agent Tools** — Specialized roles (`/plan`, `/code`, `/review`), parallel `/arena` comparison across providers, isolated Git worktree `/sandbox`, `@file` context pinning, `TRIKLY.md` project memory, hooks, and security-audited skills.
- **Minimal Purple TUI** — Animated pixel-art octopus mascot, fullscreen alternate screen buffer, live execution step trace (`/trace`), `/` command autocomplete, and 5-language UI (`en`, `it`, `fr`, `de`, `zh`).

---

## Installation

### 1. From npm

```bash
npm install -g trikly
```

### 2. One-line installer (macOS / Linux)

```bash
curl -fsSL https://raw.githubusercontent.com/riccardocorti01/trikly/main/install.sh | bash
```

### 3. From source (macOS / Linux / Windows)

```bash
git clone https://github.com/riccardocorti01/trikly.git
cd trikly
npm install
npm run build
npm link
```

**Requirements:** Node.js `>= 18` and at least one authenticated local CLI (`agy`, `claude`, or `codex`) in your `PATH`.

---

## Quick Start

```bash
cd your-project
trikly

# Optional flags
trikly --provider claude
trikly --auto
trikly --version
trikly --help
```

Inside Trikly:
1. Check detected CLIs with `/providers` or `/doctor`.
2. Run `/init` to generate a `TRIKLY.md` project memory file.
3. Start a full structured coding task with `/workflow <your goal>`, or chat normally and use `/plan`, `/code`, `/verify`, and `/review`.
4. Press `Shift+Tab` to cycle permission modes (`manual` → `acceptEdits` → `plan` → `auto`), `Esc` to cancel an active turn, or `/undo` to restore the previous checkpoint.

---

## Slash Commands

| Command | Description |
| --- | --- |
| `/workflow <goal>` | Full cycle: analyze → plan → approve → execute → verify → fix → review → report |
| `/verify [typecheck\|test\|build\|lint]` | Run auto-detected project verification checks |
| `/plan <goal>` | Read-only planner role |
| `/code [instruction]` | Coder role executing the active plan or instruction via `PatchEngine` |
| `/review [note]` | Read-only reviewer role analyzing diffs, bugs, and edge cases |
| `/arena <task\|pick>` | Run providers in parallel (read-only) and pick the best proposal |
| `/sandbox <task\|list\|apply\|drop>` | Run isolated experiments in temporary Git worktrees |
| `/fix [command]` | Run build/test and iteratively propose fixes with approval gate |
| `/providers` | Show status, binary path, and version of `agy`, `claude`, `codex` |
| `/use <agy\|claude\|codex\|auto>` | Switch active provider or enable automatic selection |
| `/handoff <provider> [note]` | Transfer compact session context to another provider |
| `/permissions [manual\|acceptEdits\|plan\|auto]` | View or switch permission mode (`Shift+Tab` also cycles) |
| `/trust [status\|grant\|revoke]` | Manage Workspace Trust for hooks and `allow` rules |
| `/hooks` | Inspect configured `.trikly/hooks.json` lifecycle hooks |
| `/skill <list\|use\|off\|add>` | Manage local and GitHub skills with static security audit |
| `/context [clear]` | Show active context (`TRIKLY.md`, `@file` pins, plan, skills, token estimate) |
| `/init` | Analyze repository and generate `TRIKLY.md` |
| `/diff` | Display formatted `git diff` |
| `/commit` | Generate a Conventional Commit message and commit after `[y/N]` |
| `/checkpoints` | List atomic checkpoints created during the session |
| `/undo [id]` | Restore the last or a specific checkpoint (protects external edits) |
| `/trace` | Show the full execution step trace of the last turn |
| `/compact` | Summarize conversation history to save context |
| `/resume [id]` | List or restore saved sessions |
| `/language [en\|it\|fr\|de\|zh]` | Switch UI and agent language |
| `/doctor` | Run full environment and workspace diagnostics |
| `/clear` / `/new` | Clear view / start a fresh session (keeps `TRIKLY.md`) |
| `/help` | Show all slash commands |
| `/exit` | Save session and exit cleanly |

Quick local shell commands can also be run directly with `!<command>` (e.g. `!git status`).

---

## Architecture

```text
src/
├── engine/               # UI-independent engine (exported as `trikly/engine`)
│   ├── index.ts          # Public barrel for CLI, VS Code extension, and future IDE
│   ├── events.ts         # Typed synchronous EngineEventBus
│   ├── session.ts        # EngineSession lifecycle, states, AbortController
│   ├── repo-analyzer.ts  # Native multi-language RepoAnalyzer + metadata fingerprint
│   ├── task-planner.ts   # Read-only TaskPlanner + Kahn topological validation
│   ├── patch.ts          # PatchEngine (multi-file, multi-hunk, rollback, binary-safe)
│   ├── verification.ts   # VerificationEngine (trust-aware, bounded, cross-platform)
│   └── workflow.ts       # Full ANALYZE→PLAN→APPROVAL→EXECUTE→VERIFY→FIX→REVIEW→REPORT
├── core/                 # Providers, tools, permissions, trust, checkpoints, i18n
└── ui/                   # Ink TUI (Mascot, Header, Feed, ApprovalPrompt, workflowRunner)
```

---

## Configuration & Environment Variables

- `TRIKLY_TIMEOUT_MS` — Sliding inactivity timeout for provider CLIs (default: `300000` ms / 5 min).
- `TRIKLY_MAX_ARGV_BYTES` — Prompt size threshold before switching to stdin/tempfile transport (default: `32768` bytes).
- `TRIKLY_NO_FALLBACK=1` — Disable automatic failover to other providers.
- `TRIKLY_DEBUG=1` — Mirror `.trikly/debug.log` entries to `stderr`.
- `TRIKLY_TRUST_FILE` — Custom path for the Workspace Trust store (default: `~/.trikly/trusted-workspaces.json`).
- `TRIKLY_AGY_ARGS` / `TRIKLY_CLAUDE_ARGS` / `TRIKLY_CODEX_ARGS` — Custom CLI argument overrides (disables automatic `readOnlyEnforced` guarantee).

---

## Compatibility & Troubleshooting

- **macOS & Linux:** Fully supported and verified.
- **Windows:** Cross-platform build script and safe `.cmd`/`.bat` shim handling (`src/core/platform.ts`) are implemented; live end-to-end verification on native Windows is still pending.
- **Provider CLIs:** Trikly invokes `agy --mode plan`, `claude --permission-mode plan`, and `codex --sandbox read-only` in `trikly-managed` mode. If `agy` points to the desktop IDE launcher instead of the headless CLI, Trikly detects and blocks it to avoid opening/closing GUI windows.
- **Hooks or `allow` rules not running:** New repositories are untrusted by default. Run `/trust grant` after inspecting `.trikly/hooks.json` and `.trikly/settings.json`.

See [SECURITY.md](SECURITY.md) for the full security model and documented limitations.

---

## Roadmap

The UI-independent `trikly/engine` foundation is designed to support:
- Headless CLI / programmatic JSON API mode.
- VS Code extension and VS Code Skills integration.
- Model Context Protocol (MCP) server/client support.
- Dedicated Trikly IDE sharing the exact same engine.

---

## License

Licensed under the [Apache License 2.0](LICENSE).
