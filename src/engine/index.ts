/**
 * Public UI-independent entry point for the Trikly coding engine.
 * Designed for reuse across the CLI TUI, headless API, VS Code extension,
 * and future Trikly IDE without any React/Ink/terminal dependencies.
 */
export * from './events.js';
export * from './session.js';
export * from './patch.js';
export * from './repo-analyzer.js';
export * from './task-planner.js';
export * from './verification.js';
export * from './workflow.js';
