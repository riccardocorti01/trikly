# Changelog

All notable changes to **Trikly** will be documented in this file.

## [1.1.0] — 2026-12-29

### Added
- **UI-Independent Coding Engine (`src/engine/`, exported as `trikly/engine`):**
  - `EngineEventBus` and `EngineSession` for typed lifecycle events, state transitions, and cancellation.
  - `RepoAnalyzer` for native multi-language repository intelligence (Node/TS, Python, Rust, Go, Java), metadata-only recursive fingerprinting, deterministic caching, concurrent `inFlight` deduplication, and Git porcelain `-z` parsing.
  - `TaskPlanner` for structured read-only `WorkPlan` generation, Kahn topological dependency ordering, cycle/path-traversal/sensitive-file rejection, and approve/modify/reject lifecycle.
  - `PatchEngine` (`create_file`, `edit_file`, `delete_file`, `rename_file`, `apply_patch`) with pre-write validation, multi-hunk support, binary protection, concurrency conflict detection, and rollback.
  - `CheckpointManager v2` with atomic multi-file snapshots, byte-accurate binary backups, and external-edit conflict protection on `/undo`.
  - `VerificationEngine` with auto-detection of `typecheck`, `test`, `build`, and `lint` commands, Workspace Trust and script-body safety checks, `AbortSignal`, timeouts, and bounded output.
  - `runCodingWorkflow` implementing `ANALYZE → PLAN → APPROVAL → EXECUTE → VERIFY → FIX (bounded) → VERIFY → REVIEW → REPORT`.
- **TUI Integration:**
  - `/workflow <goal>` and `/verify [typecheck|test|build|lint]` slash commands with live stage tracking and interactive plan approval (`ApprovalPrompt`).
  - Purple pixel-art octopus mascot (`Mascot.tsx`), collapsible header, live step trace (`/trace`), autocomplete for `/` commands, and 5-language i18n (`en`, `it`, `fr`, `de`, `zh`).
- **Multi-Provider & Multi-Agent Capabilities:**
  - Automatic detection and reuse of authenticated local CLIs (`agy`, `claude`, `codex`) with zero mandatory API keys, streaming output, failover, `/handoff`, `/arena`, `/sandbox` (Git worktrees), `TRIKLY.md` memory, `@file` context pinning, hooks, and audited GitHub skills.
- **Security & Cross-Platform:**
  - Workspace Trust with SHA-256 integrity checks on `.trikly/hooks.json` and `.trikly/settings.json`.
  - `trikly-managed` read-only provider enforcement, secret redaction across logs/streams/reports, symlink/path-traversal protection, and Windows `.cmd` shim safe spawning (`src/core/platform.ts`) + cross-platform build script.
- **Open-Source Readiness:**
  - Apache-2.0 license, `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, and `CHANGELOG.md`.
