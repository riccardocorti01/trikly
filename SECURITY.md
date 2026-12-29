# Security Policy

## Supported Versions

Security fixes are applied to the latest `1.x` release on `main`.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.
Report vulnerabilities privately via GitHub Security Advisories on the repository (`Security` → `Report a vulnerability`) with:
- A clear description of the issue and affected component.
- Minimal reproduction steps.
- Potential impact and any suggested mitigation.

We aim to acknowledge reports within 72 hours.

## Security Model & Guarantees

Trikly is designed to minimize blast radius when orchestrating AI coding providers on local repositories:

1. **Workspace Trust (`src/core/trust.ts`)**
   - Every repository starts **untrusted**.
   - `.trikly/hooks.json` hooks and `.trikly/settings.json` `allow` rules are disabled until the user explicitly trusts the workspace (`/trust grant`).
   - Trust is bound to canonical realpath and SHA-256 hashes of `.trikly/hooks.json` and `.trikly/settings.json`. Modifying or creating either file automatically invalidates trust.
   - Nested subdirectories never inherit trust from parent directories.

2. **Trikly-Managed Filesystem Control (`src/engine/patch.ts`, `src/core/router.ts`)**
   - Local CLIs (`agy`, `claude`, `codex`) are invoked with native read-only flags (`--mode plan`, `--permission-mode plan`, `--sandbox read-only`) in `trikly-managed` mode so mutations pass through Trikly's `PatchEngine`, permission engine, and `CheckpointManager`.
   - Custom `TRIKLY_*_ARGS` overrides disable the `readOnlyEnforced` guarantee; read-only roles, `TaskPlanner`, and `Arena` block unguarded overrides unless explicitly authorized.

3. **Sensitive File & Secret Protection (`src/core/secrets.ts`, `src/core/tools.ts`)**
   - Sensitive files (`.env*`, `.ssh`, private keys, `.kube/config`, `.docker/config.json`, `secrets.json`, `credentials.json`, `.git/*`, etc.) are denied before reading content or generating diffs.
   - Symlinks and path traversal (`..`) are resolved via `realpath` and blocked from escaping the workspace or bypassing sensitive-file checks.
   - Logs, streaming chunks, verification output, and session records are passed through `redactSecrets()`.

4. **Verification & Shell Safety (`src/engine/verification.ts`, `src/core/permissions.ts`)**
   - Destructive shell patterns (`rm -rf`, `curl | sh`, `git push --force`, `mkfs`, `dd`, secret exfiltration) are blocked in `auto`/`plan` modes and flagged in `manual` mode.
   - `VerificationEngine` inspects both the command and underlying `package.json` script body before spawning, enforces Workspace Trust, runs with `shell: false` on POSIX, and validates/quotes arguments for Windows `.cmd` shims.

## Documented Limitations

- **Indirect scripts:** Static checks catch dangerous patterns directly inside `package.json` scripts, but cannot statically verify arbitrary code inside external scripts (e.g. `node scripts/custom.js`). Workspace Trust and explicit user approval remain the primary boundary.
- **Native CLI enforcement:** Read-only behavior of external CLIs (`agy`, `claude`, `codex`) ultimately depends on each CLI's own implementation of its read-only flag.
- **Prompt injection:** System prompts explicitly instruct models to treat repository files, `TRIKLY.md`, and tool outputs as untrusted data, but prompt-level defenses are defense-in-depth and do not replace permission gates and Workspace Trust.
