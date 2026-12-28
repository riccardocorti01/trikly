# Changelog

All notable changes to **Trikly** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- Relicensed project from MIT to **Apache License 2.0** (`LICENSE`, `NOTICE`, `package.json`).
- Synchronized CLI `--version`, TUI header version, and `package-lock.json` dynamically with `package.json` (`1.0.0`).
- Updated CLI `--help` to accurate English and added rejection for unknown CLI flags.
- Hardened `install.sh` with `ERR` cleanup trap, upgrade rollback to previous commit on failure, local-commit protection, OS compatibility notice, safe lockfile installation (`npm ci`), and post-link `PATH` check.
- Made `npm run build` cross-platform for native Windows, macOS, and Linux (replacing shell `chmod +x` with Node `fs.chmodSync`).
- Expanded `README.md` and added open-source community files (`CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, `CHANGELOG.md`, GitHub issue/PR templates, and CI workflow).

### Security
- Enforced symlink-safe canonical `realpath` workspace containment (including multi-hop dangling symlink chains and symlink loop detection) across file tools, `@file` context pinning, atomic checkpoints, and git worktree sandboxes.
- Enforced `.trikly/settings.json` `deny` rules and sensitive-path protection across `read_file`, `search_code`, and `list_files` (preventing unauthorized reads of `.env`, keys, and denied paths).
- Scrubbed common secret/credential environment variables from `run_command` and lifecycle hook child processes by default (configurable via `TRIKLY_INHERIT_SECRETS=1`).
- Redacted common API keys, tokens, quoted secret assignments, JSON secret fields, and private keys directly in `formatDebugSummary()` and `.trikly/debug.log`, and tightened permissions (`0600`) on debug logs (including pre-existing logs), temporary prompt files, and checkpoint backups.
- Expanded sensitive file protection to cover `.trikly/settings.json`, `.trikly/hooks.json`, `.npmrc`, `*.pem`, `*.key`, and SSH private keys, requiring explicit approval even in `acceptEdits` mode.
- Required explicit user approval before activating `/skill add` repositories with security audit findings even in `auto` mode.
- Reset streamed output buffers on provider failover so partial output from a failed provider cannot contaminate or duplicate tool calls in the fallback turn.
- Added output buffer caps (1 MB for `run_command`, 256 KB for hooks), stricter GitHub URL validation for `/skill add`, and pre-validation of checkpoint backups before mutating workspace files.

## [1.0.0] - 2026-12-28

### Added
- Fullscreen purple Ink TUI with animated pixel-art octopus mascot and compact header mode.
- Multi-CLI provider auto-detection, streaming router, and automatic failover for `agy`, `claude`, and `codex`.
- Specialized sub-agent roles (`/plan`, `/code`, `/review`), parallel `/arena` comparison, and ephemeral git worktree `/sandbox`.
- Atomic pre-edit checkpoints (`/checkpoints`, `/undo`), project memory (`/init`, `TRIKLY.md`), `@file` context pinning (`/context`), and session management (`/new`, `/compact`, `/resume`).
- Granular permission modes (`manual`, `acceptEdits`, `plan`, `auto`), lifecycle hooks (`/hooks`), local & GitHub skill loader with static security audit (`/skill`), native git helpers (`/diff`, `/commit`), `/fix` loop, `/doctor`, and multi-language UI (`/language`).
