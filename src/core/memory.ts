import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { listFiles } from './tools.js';

export const TRIKLY_MEMORY_FILE = 'TRIKLY.md';
const MAX_MEMORY_CHARS = 6000;

interface PackageJsonShape {
  name?: unknown;
  description?: unknown;
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function loadProjectMemory(cwd: string): Promise<string | null> {
  const memoryPath = path.join(path.resolve(cwd), TRIKLY_MEMORY_FILE);
  try {
    const raw = await readFile(memoryPath, 'utf8');
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.length > MAX_MEMORY_CHARS) {
      return `${trimmed.slice(0, MAX_MEMORY_CHARS)}\n… (TRIKLY.md troncato)`;
    }
    return trimmed;
  } catch {
    return null;
  }
}

async function readPackageJson(cwd: string): Promise<PackageJsonShape | null> {
  try {
    const raw = await readFile(path.join(path.resolve(cwd), 'package.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return parsed as PackageJsonShape;
    }
  } catch {
    // No package.json or invalid JSON.
  }
  return null;
}

export async function detectProjectCheckCommand(
  cwd: string,
): Promise<string | null> {
  const pkg = await readPackageJson(cwd);
  const scripts = pkg?.scripts;
  if (!scripts || typeof scripts !== 'object') {
    return null;
  }

  const priority = ['build', 'test', 'typecheck', 'lint'] as const;
  for (const name of priority) {
    if (typeof scripts[name] === 'string' && scripts[name].trim().length > 0) {
      return name === 'test' ? 'npm test' : `npm run ${name}`;
    }
  }
  return null;
}

export async function generateProjectMemory(
  cwd: string,
): Promise<{ filePath: string; content: string }> {
  const root = path.resolve(cwd);
  const pkg = await readPackageJson(root);
  const projectName =
    typeof pkg?.name === 'string' && pkg.name.trim().length > 0
      ? pkg.name.trim()
      : path.basename(root);

  const stackItems: string[] = [];
  if (pkg) {
    stackItems.push('Node.js / npm');
    const allDeps = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ]);
    if (allDeps.has('typescript')) stackItems.push('TypeScript');
    if (allDeps.has('react')) stackItems.push('React');
    if (allDeps.has('ink')) stackItems.push('Ink (Terminal UI)');
    if (allDeps.has('next')) stackItems.push('Next.js');
    if (allDeps.has('vite')) stackItems.push('Vite');
    if (allDeps.has('vitest')) stackItems.push('Vitest');
    if (allDeps.has('jest')) stackItems.push('Jest');
    if (allDeps.has('express')) stackItems.push('Express');
  }

  if (await fileExists(path.join(root, 'tsconfig.json'))) {
    if (!stackItems.includes('TypeScript')) stackItems.push('TypeScript');
  }
  if (await fileExists(path.join(root, 'pyproject.toml'))) {
    stackItems.push('Python (pyproject.toml)');
  }
  if (await fileExists(path.join(root, 'Cargo.toml'))) {
    stackItems.push('Rust (Cargo)');
  }
  if (await fileExists(path.join(root, 'go.mod'))) {
    stackItems.push('Go');
  }
  if (stackItems.length === 0) {
    stackItems.push('Generic repository');
  }

  const scriptEntries = Object.entries(pkg?.scripts ?? {}).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
  const scriptsSection =
    scriptEntries.length > 0
      ? scriptEntries
          .map(([name, cmd]) => `- \`${name === 'test' ? 'npm test' : `npm run ${name}`}\` — \`${cmd}\``)
          .join('\n')
      : '- No package.json scripts detected.';

  const treeResult = await listFiles(root, { maxDepth: 2, maxEntries: 80 });
  const structureBody = treeResult.ok ? treeResult.output : '(unavailable)';

  const descriptionLine =
    typeof pkg?.description === 'string' && pkg.description.trim().length > 0
      ? `\n${pkg.description.trim()}\n`
      : '\n';

  const content = [
    `# Project Memory — ${projectName}`,
    descriptionLine.trimEnd(),
    '## Stack',
    ...stackItems.map((item) => `- ${item}`),
    '',
    '## Scripts',
    scriptsSection,
    '',
    '## Structure',
    '```text',
    structureBody,
    '```',
    '',
    '## Agent Rules',
    '- Make minimal, targeted edits and preserve existing code style and conventions.',
    '- Never commit secrets, `.env` files, or `.trikly/` runtime state.',
    '- Always verify changes with the project build/test command when applicable.',
    '- Prefer read-only inspection (`/plan`, `/review`) before risky multi-file refactors.',
    '',
  ].join('\n');

  const filePath = path.join(root, TRIKLY_MEMORY_FILE);
  await writeFile(filePath, content, 'utf8');

  return { filePath, content };
}
