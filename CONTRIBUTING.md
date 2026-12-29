# Contributing to Trikly

Thank you for your interest in contributing to **Trikly**!

## Architecture Overview

Trikly separates its UI-independent coding engine from the terminal interface:

- `src/engine/` — UI-independent engine (`EngineEventBus`, `EngineSession`, `RepoAnalyzer`, `TaskPlanner`, `PatchEngine`, `VerificationEngine`, `runCodingWorkflow`). **Must never import React, Ink, or `src/ui/*`.**
- `src/core/` — CLI provider detection/routing (`agy`, `claude`, `codex`), tools, permissions, Workspace Trust, checkpoints, hooks, skills, sessions, i18n, and cross-platform helpers.
- `src/ui/` — Ink terminal UI (purple pixel-art mascot, collapsible header, feed, approval prompts, live status, workflow bridge).
- `tests/` — Automated Node test runner suites (`node --test`).

## Local Setup

```bash
git clone https://github.com/riccardocorti01/trikly.git
cd trikly
npm install
npm run typecheck
npm test
```

## Development Rules

1. **No mandatory API keys:** Trikly must continue reusing locally installed and authenticated `agy`, `claude`, and `codex` CLIs.
2. **Engine isolation:** Keep `src/engine/` 100% free of React/Ink/UI imports so it can be reused by future VS Code extensions, headless APIs, and IDEs.
3. **Security first:** Never bypass `PatchEngine`, `evaluateToolPermission`, `isSensitiveFilePath`, `resolveSafePath`, or `Workspace Trust`.
4. **Tests required:** Every bug fix or new feature must include automated tests under `tests/`.
5. **Cross-platform:** Avoid POSIX-only shell assumptions in scripts and process spawning; ensure compatibility with macOS, Linux, and Windows.

## Verification Checklist Before Opening a PR

```bash
npm run typecheck
npm test
git diff --check
```

## License

By contributing to Trikly, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
