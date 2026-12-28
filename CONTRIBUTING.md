# Contributing to Trikly

Thank you for your interest in **Trikly**!

Trikly is a personal open-source project created and maintained by Riccardo Corti (`@riccardocorti01`), who retains final direction over the roadmap, design, and accepted contributions. Thoughtful bug reports, security reports, documentation fixes, and focused pull requests are always welcome.

## Before You Start

- For **bugs** or **small improvements** (typos, documentation, targeted fixes), feel free to open an issue or pull request directly.
- For **new features or architectural changes**, please open an issue first to discuss the proposal before investing time in a large implementation.
- Preserve Trikly's core design principles: clean terminal UX, the purple pixel-art octopus mascot, minimal dependencies, and safe defaults.

## Development Setup

Requirements: **Node.js >= 18**, **npm**, and **git**.

```bash
git clone https://github.com/riccardocorti01/trikly.git
cd trikly
npm ci
```

Useful scripts:

```bash
npm run dev        # Run Trikly directly from TypeScript via tsx
npm run typecheck  # Strict TypeScript check (tsc --noEmit)
npm run build      # Compile TypeScript to dist/ and chmod +x dist/cli.js
npm test           # Run unit and security tests
```

## Pull Request Guidelines

1. Branch from `main` and keep pull requests focused on a single concern.
2. Make sure `npm run typecheck`, `npm run build`, and `npm test` all pass locally.
3. Add or update unit tests for bug fixes and security-sensitive logic.
4. Keep documentation (`README.md`, CLI `--help`, `CHANGELOG.md` if applicable) accurate to actual implemented behavior.
5. Do not commit secrets, `.env` files, or `.trikly/` runtime state.
6. Use clear commit messages (Conventional Commits such as `fix: ...`, `feat: ...`, `docs: ...` are preferred).

## Code of Conduct

All participants are expected to follow our [Code of Conduct](CODE_OF_CONDUCT.md).

## Security Vulnerabilities

Please do **not** report security vulnerabilities in public GitHub issues. Follow the process in [SECURITY.md](SECURITY.md).

## Licensing of Contributions

By submitting a contribution to Trikly, you agree that your contribution is licensed under the **Apache License, Version 2.0** (see [LICENSE](LICENSE), Section 5).
