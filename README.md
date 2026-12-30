# 🐙 Trikly v1.1.0 — A New Generation of AI Coding

**Your terminal. Your AI agents. Your development workflow.**

https://github.com/user-attachments/assets/b8d5fc39-0ca5-4fa5-8022-40677fa322d9

Trikly is an open-source AI Coding Agent designed to make software development more powerful, accessible, and secure.

It brings leading AI coding agents together through a unified terminal experience, combining their capabilities with native multi-agent orchestration and an independent coding engine.

Trikly doesn't just help you write code. It helps you understand projects, plan changes, execute tasks, verify results, and improve software through a structured development workflow.

Version **1.1.0** represents a major milestone in Trikly's evolution, introducing a new UI-independent engine, a more complete coding workflow, extensive security improvements, and stronger cross-platform foundations.

---

## ✨ What's New in v1.1.0

### 🧠 1. Independent Coding Engine

One of the biggest architectural improvements in this release is the introduction of a dedicated coding engine, independent of the terminal interface.

Available through the `trikly/engine` package export, it provides the foundation for future integrations and development experiences beyond the CLI.

Core components include:

- **EngineSession** — manages execution sessions and their lifecycle.
- **EngineEventBus** — provides structured, typed events for engine operations.
- **RepoAnalyzer** — analyzes project structure, manifests, dependencies, and Git information.
- **TaskPlanner** — creates and validates structured development plans.
- **PatchEngine** — manages controlled file modifications with safety checks.
- **VerificationEngine** — executes project verification commands.
- **Coding Workflow** — orchestrates the complete development process.

This architecture separates the intelligence and execution layer from the user interface, making Trikly more modular and extensible.

### 🚀 2. Complete Coding Workflow

Trikly introduces a structured development workflow through the new `/workflow` command.

The workflow is designed around the following stages:

1. **ANALYZE** — inspect the repository and understand its structure.
2. **PLAN** — create a structured implementation plan.
3. **APPROVAL** — review and approve the proposed plan.
4. **EXECUTE** — perform controlled development operations.
5. **VERIFY** — run relevant checks and tests.
6. **FIX** — attempt bounded corrections when verification fails.
7. **VERIFY AGAIN** — check the results of corrections.
8. **REVIEW** — independently review the changes.
9. **REPORT** — summarize the outcome.

Developers remain in control through explicit approval and permission safeguards.

Additional commands:

- `/workflow` — launch the coding workflow.
- `/verify` — run project verification.
- `/trace` — inspect workflow execution information.

### 🤖 3. Multi-Agent Architecture

Trikly is designed to work with multiple AI coding agents through their existing CLI integrations.

It can detect and use supported installed tools, including:

- Google Antigravity (`agy`)
- Claude Code (`claude`)
- OpenAI Codex (`codex`)

Availability depends on installation, authentication, and environment configuration.

The goal is simple: use the AI tools you already have, bring them into one unified experience, and coordinate their capabilities through Trikly.

### 🔒 4. Security & Workspace Protection

Security remains a fundamental part of Trikly's architecture.

Version 1.1.0 brings substantial improvements, including:

- Workspace Trust and integrity validation.
- Sensitive-file protection.
- Symlink containment and path validation.
- Secret detection and redaction.
- Safer shell command execution.
- Permission enforcement for file operations.
- Controlled code modifications through PatchEngine.
- Checkpoint creation and rollback support.
- Improved sandbox integration.
- Prompt-injection defenses.
- Safer process execution across operating systems.

The objective is to provide powerful automation without sacrificing developer control.

### 🛠️ 5. PatchEngine & Checkpoint Improvements

The new PatchEngine introduces a controlled approach to modifying project files.

It supports:

- File creation and editing.
- File deletion and renaming.
- Patch application.
- Dry-run operations.
- SHA-256 concurrency checks.
- Permission validation.
- Automatic rollback on failed transactions.
- Checkpoint integration.

Checkpoint improvements include support for tracking created, modified, deleted, and renamed files, with safer restoration and conflict detection.

### 🌍 6. Cross-Platform Improvements

Trikly continues to strengthen its foundations across:

- Windows
- macOS
- Linux

This release includes improvements to process spawning, Windows command shims, build scripts, installation handling, and automated CI coverage across multiple operating systems.

### 📚 7. Open Source & Developer Experience

Trikly continues its development as an open-source project under the **Apache License 2.0**.

This release also includes improvements to project documentation and contribution infrastructure:

- Updated README and CHANGELOG.
- `SECURITY.md`
- `CONTRIBUTING.md`
- `CODE_OF_CONDUCT.md`
- `NOTICE`
- GitHub Actions CI.
- Expanded automated regression and security tests.

---

## 📦 Installation

Install Trikly globally using npm:

```bash
npm install -g trikly
```

Start Trikly:

```bash
trikly
```

Check your environment:

```bash
/doctor
```

No complicated initial configuration is required when supported authenticated agent CLIs are already installed and available.

---

## 🐙 What's Next?

Version 1.1.0 establishes a stronger foundation for the future of Trikly.

The independent engine opens the door to additional interfaces and integrations, while native multi-agent orchestration continues to evolve.

Our long-term vision is to build a powerful, extensible AI Coding Agent that combines intelligent planning, controlled execution, verification, and collaboration between AI agents.

---

## 💜 The Trikly Philosophy

We believe the future of software development should not depend on a single AI agent.

It should be about combining intelligence, tools, and workflows into one coherent development experience.

Trikly is built around that idea.

**One terminal. Multiple agents. One unified coding experience.**

🐙 **Welcome to Trikly.**

---

### 🔗 Links

- **GitHub Repository:** https://github.com/riccardocorti01/trikly
- **npm Package:** https://www.npmjs.com/package/trikly
- **Installation:** `npm install -g trikly`

**Full Changelog:** v1.0.0 → v1.1.0
