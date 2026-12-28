# Security Policy

## Supported Versions

Only the latest release on `main` receives security fixes.

| Version | Supported |
| --- | --- |
| 1.0.x | Yes |
| < 1.0.0 | No |

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via **GitHub Security Advisories** on this repository (`Security` → `Advisories` → `Report a vulnerability` at <https://github.com/riccardocorti01/trikly/security/advisories/new>).

Please include:
- A clear description of the vulnerability and potential impact.
- Steps to reproduce or a minimal proof of concept.
- Affected version(s), OS, and Node.js version.
- Any suggested remediation if known.

You can expect an acknowledgment within 5 business days and updates as a fix is prepared.

## Security Model & Scope

Trikly is a local terminal coding agent that executes tools and orchestrates local AI CLI providers (`agy`, `claude`, `codex`) on your machine:

- **Filesystem isolation:** Local file tools, `@file` pinning, checkpoints, and git worktree sandbox apply enforce canonical `realpath` checks so neither `..` traversal nor symlinks can escape the active workspace directory.
- **Approval gates:** By default (`manual` mode), file edits and shell commands require explicit interactive confirmation. Built-in safety guards block destructive shell commands and sensitive file edits in `auto` and `plan` modes, and prompt for sensitive file edits even in `acceptEdits` mode.
- **Environment scrubbing:** Arbitrary shell commands (`run_command`) and lifecycle hooks strip common credential environment variables by default (opt out via `TRIKLY_INHERIT_SECRETS=1`). Provider CLIs (`agy`, `claude`, `codex`) inherit the user environment needed for their own authentication.
- **Log redaction:** `.trikly/debug.log` and temporary prompt files are created with owner-only permissions (`0600`) and common API key/token patterns are redacted before writing logs.
- **Untrusted repositories:** Running `/fix`, `!<cmd>`, or `.trikly/hooks.json` in an untrusted repository executes commands defined by that repository or user input. Always review `.trikly/hooks.json`, `.trikly/settings.json`, and `package.json` scripts in untrusted projects.

## Known Dependency Advisories

- **`diff` (`^7.0.0`) — `GHSA-73rr-hh4g-fpgx` (Low severity):** Denial-of-service advisory in `jsdiff`'s `parsePatch` and `applyPatch` functions (`diff` `6.0.0–8.0.2`). Trikly only imports `createTwoFilesPatch` from `diff` and never invokes `parsePatch` or `applyPatch`, so this advisory is not exploitable in Trikly. Upgrading to `diff@10.x` is a breaking major change and will be evaluated separately in a dedicated update.
