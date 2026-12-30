#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { render } from 'ink';
import { loadLocaleSync } from './core/i18n.js';
import type { ProviderSelection } from './core/types.js';
import { APP_VERSION } from './core/version.js';
import { App } from './ui/App.js';

const VERSION = APP_VERSION;

function printHelp(): void {
  console.log(`trikly v${VERSION} — AI Coding Agent with native multi-agent capabilities

Usage:
  trikly [options]

Options:
  --auto                       Start in auto permission mode (dangerous patterns stay blocked)
  --provider <name>            Initial provider: agy | claude | codex | auto
  -v, --version                Print version
  -h, --help                   Show this help

Key slash commands:
  /workflow <goal>             Full cycle: analyze -> plan -> approve -> execute -> verify -> fix -> review
  /verify [kinds]              Run project verification (typecheck, test, build, lint)
  /plan <goal>                 Read-only planner role
  /code [instruction]          Coder role with PatchEngine + checkpoints
  /review [note]               Read-only reviewer role
  /arena <task>                Compare available providers in parallel
  /sandbox <task|list|apply>   Isolated Git worktree execution
  /providers                   Inspect detected local CLIs (agy, claude, codex)
  /use <agy|claude|codex|auto> Select active provider
  /permissions [mode]          Set permission mode (manual|acceptEdits|plan|auto)
  /trust [status|grant|revoke] Manage Workspace Trust
  /undo [id]                   Restore checkpoint atomically
  /doctor                      Run environment diagnostics
  /help                        Full slash command list
  /exit                        Save session and exit`);
}

function isProviderSelection(value: string): value is ProviderSelection {
  return (
    value === 'auto' ||
    value === 'agy' ||
    value === 'claude' ||
    value === 'codex'
  );
}

const args = process.argv.slice(2);
let autoApprove = false;
let initialProvider: ProviderSelection | undefined;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '-h' || arg === '--help') {
    printHelp();
    process.exit(0);
  }
  if (arg === '-v' || arg === '--version') {
    console.log(`trikly ${VERSION}`);
    process.exit(0);
  }
  if (arg === '--auto') {
    autoApprove = true;
    continue;
  }
  if (arg === '--provider') {
    const next = args[i + 1]?.toLowerCase();
    if (!next || !isProviderSelection(next)) {
      console.error(
        'Errore: --provider richiede uno tra: agy, claude, codex, auto',
      );
      process.exit(1);
    }
    initialProvider = next;
    i += 1;
    continue;
  }
  if (arg && arg.startsWith('--provider=')) {
    const value = arg.slice('--provider='.length).toLowerCase();
    if (!isProviderSelection(value)) {
      console.error(
        'Errore: --provider richiede uno tra: agy, claude, codex, auto',
      );
      process.exit(1);
    }
    initialProvider = value;
    continue;
  }
  if (arg && arg.startsWith('-')) {
    console.error(`Error: unknown option "${arg}". Run "trikly --help" for usage.`);
    process.exit(1);
  }
}

let terminalRestored = false;

function enterFullscreen(): void {
  if (process.stdout.isTTY) {
    process.stdout.write('\x1b[?1049h\x1b[2J\x1b[H');
  }
}

function restoreTerminal(): void {
  if (terminalRestored) return;
  terminalRestored = true;
  if (process.stdout.isTTY) {
    process.stdout.write('\x1b[?1049l');
  }
}

loadLocaleSync(process.cwd());
enterFullscreen();

let shouldRestart = false;

const instance = render(
  <App
    cwd={process.cwd()}
    autoApprove={autoApprove}
    initialProvider={initialProvider}
    onRequestRestart={() => {
      shouldRestart = true;
    }}
  />,
  { exitOnCtrlC: false },
);

process.once('exit', restoreTerminal);
process.once('SIGTERM', () => {
  instance.unmount();
  restoreTerminal();
  process.exit(0);
});

void instance.waitUntilExit().finally(() => {
  restoreTerminal();
  if (shouldRestart) {
    const child = spawn(process.execPath, process.argv.slice(1), {
      cwd: process.cwd(),
      stdio: 'inherit',
      env: process.env,
    });
    child.on('exit', (code) => {
      process.exit(code ?? 0);
    });
  }
});
