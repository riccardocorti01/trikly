import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import {
  lstat,
  readdir,
  readFile,
  realpath,
  stat,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { isSensitiveFilePath, redactSecrets } from '../core/secrets.js';
import type { EngineEventBus } from './events.js';

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_DEPTH = 8;
const DEFAULT_MAX_FILES = 5000;
const DEFAULT_MAX_IMPORT_FILES = 100;
const DEFAULT_CACHE_TTL_MS = 60_000;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_GITIGNORE_BYTES = 64 * 1024;
const MAX_SOURCE_IMPORT_BYTES = 128 * 1024;
const MAX_MID_SCAN_RETRIES = 1;

// NOTE: `references` is intentionally NOT excluded globally so external repos
// with `src/references/` or their own `references/` folder are preserved.
// Trikly's own root `references/` clone dir is detected contextually.
export const DEFAULT_EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'vendor',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.trikly',
]);

// Directories excluded by default only at repository root so nested source
// folders like `src/build/` or `src/out/` are not silently dropped.
export const ROOT_ONLY_EXCLUDED_DIRS = new Set([
  'build',
  'out',
]);

export type ProjectEcosystem =
  | 'node'
  | 'python'
  | 'rust'
  | 'go'
  | 'java'
  | 'kotlin'
  | 'dotnet'
  | 'php'
  | 'ruby'
  | 'swift'
  | 'dart'
  | 'unknown';

export type ProjectType =
  | 'application'
  | 'library'
  | 'monorepo'
  | 'multi-package'
  | 'unknown';

export interface LanguageStat {
  name: string;
  fileCount: number;
  totalBytes: number;
  percentage: number;
  role: 'primary' | 'secondary';
}

export interface FrameworkEvidence {
  name: string;
  category:
    | 'frontend'
    | 'backend'
    | 'fullstack'
    | 'mobile'
    | 'cli'
    | 'testing'
    | 'tooling'
    | 'runtime';
  evidence: string;
}

export interface ManifestInfo {
  path: string;
  ecosystem: ProjectEcosystem;
  parsed: boolean;
  name?: string;
  moduleType?: 'esm' | 'commonjs' | 'unknown';
  workspaces?: string[];
  note?: string;
}

export interface DependencySummary {
  runtime: string[];
  development: string[];
  totalCount: number;
}

export interface ImportantFileEntry {
  path: string;
  category:
    | 'manifest'
    | 'entry_point'
    | 'config'
    | 'docs'
    | 'core_module'
    | 'test';
  reason: string;
}

export type DirectoryRole =
  | 'root'
  | 'source'
  | 'test'
  | 'docs'
  | 'config'
  | 'scripts'
  | 'assets'
  | 'packages'
  | 'other';

export interface DirectoryNode {
  name: string;
  path: string;
  role: DirectoryRole;
  fileCount: number;
  children?: DirectoryNode[];
}

export interface ModuleEdge {
  from: string;
  to: string;
}

export interface ModuleRelationSummary {
  analyzedLanguages: string[];
  unsupportedLanguages: string[];
  analyzedFileCount: number;
  totalCandidateCount: number;
  truncated: boolean;
  truncationReasons: string[];
  edges: ModuleEdge[];
  centralModules: Array<{
    path: string;
    incomingCount: number;
    outgoingCount: number;
  }>;
}

export interface GitRepoInfo {
  available: boolean;
  isRepo: boolean;
  branch: string | null;
  hasChanges: boolean;
  hasConflicts: boolean;
  modifiedFiles: string[];
  untrackedFiles: string[];
  error?: string;
}

export interface RepoAnalysisMetadata {
  analyzedAt: string;
  durationMs: number;
  scannedFiles: number;
  scannedDirectories: number;
  skippedEntries: number;
  partial: boolean;
  truncationReasons: string[];
  fingerprint: string;
  fromCache: boolean;
}

export interface RepoAnalysisResult {
  rootPath: string;
  projectName: string;
  projectNameSource: 'manifest' | 'directory' | 'unknown';
  projectType: ProjectType;
  description: string | null;
  languages: LanguageStat[];
  frameworks: FrameworkEvidence[];
  packageManagers: string[];
  manifests: ManifestInfo[];
  entryPoints: string[];
  sourceDirectories: string[];
  testDirectories: string[];
  configurationFiles: string[];
  documentationFiles: string[];
  dependencySummary: DependencySummary;
  scripts: Record<string, string>;
  gitInfo: GitRepoInfo;
  directoryTree: DirectoryNode;
  importantFiles: ImportantFileEntry[];
  sensitiveFilesDetected: string[];
  moduleRelations: ModuleRelationSummary;
  warnings: string[];
  analysisMetadata: RepoAnalysisMetadata;
}

export interface AnalyzeRepoOptions {
  maxDepth?: number;
  maxFiles?: number;
  maxImportFiles?: number;
  excludeDirs?: ReadonlyArray<string>;
  includeGit?: boolean;
  forceRefresh?: boolean;
  cacheTtlMs?: number;
  signal?: AbortSignal;
  events?: EngineEventBus;
  gitBinary?: string;
  /**
   * Optional internal test hook called after scanning and before final
   * fingerprint verification / cache commit.
   */
  onBeforeFinalizeHook?: () => Promise<void> | void;
}

export class AnalysisCancelledError extends Error {
  constructor(message = 'Analisi del repository annullata.') {
    super(message);
    this.name = 'AnalysisCancelledError';
  }
}

interface NormalizedOptions {
  maxDepth: number;
  maxFiles: number;
  maxImportFiles: number;
  includeGit: boolean;
  gitBinary: string;
  excludeDirs: string[];
}

interface ScannedFile {
  relPath: string;
  absPath: string;
  size: number;
  ext: string;
  base: string;
}

interface CacheEntry {
  rootPath: string;
  result: RepoAnalysisResult;
  storedAt: number;
  startedAt: number;
  fingerprint: string;
}

interface InFlightEntry {
  cacheKey: string;
  rootPath: string;
  internalController: AbortController;
  promise: Promise<RepoAnalysisResult>;
  subscribers: Set<symbol>;
}

export interface GitignoreRule {
  raw: string;
  negated: boolean;
  dirOnly: boolean;
  rootOnly: boolean;
  regex: RegExp;
}

const EXTENSION_LANGUAGE_MAP: Readonly<Record<string, string>> = {
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.mts': 'TypeScript',
  '.cts': 'TypeScript',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.py': 'Python',
  '.pyi': 'Python',
  '.java': 'Java',
  '.kt': 'Kotlin',
  '.kts': 'Kotlin',
  '.c': 'C',
  '.h': 'C/C++ Header',
  '.cc': 'C++',
  '.cpp': 'C++',
  '.cxx': 'C++',
  '.hpp': 'C++',
  '.cs': 'C#',
  '.go': 'Go',
  '.rs': 'Rust',
  '.php': 'PHP',
  '.rb': 'Ruby',
  '.swift': 'Swift',
  '.m': 'Objective-C',
  '.mm': 'Objective-C++',
  '.dart': 'Dart',
  '.html': 'HTML',
  '.htm': 'HTML',
  '.css': 'CSS',
  '.scss': 'SCSS',
  '.sass': 'SASS',
  '.less': 'LESS',
  '.sql': 'SQL',
  '.sh': 'Shell',
  '.bash': 'Shell',
  '.zsh': 'Shell',
};

const CONFIG_FILENAMES = new Set([
  'tsconfig.json',
  'jsconfig.json',
  'vite.config.ts',
  'vite.config.js',
  'vitest.config.ts',
  'vitest.config.js',
  'jest.config.ts',
  'jest.config.js',
  'jest.config.cjs',
  'next.config.js',
  'next.config.mjs',
  'next.config.ts',
  'nuxt.config.ts',
  'astro.config.mjs',
  'webpack.config.js',
  'rollup.config.js',
  'eslint.config.js',
  'eslint.config.mjs',
  '.eslintrc.json',
  '.eslintrc.js',
  '.prettierrc',
  '.prettierrc.json',
  'ruff.toml',
  'mypy.ini',
  'pytest.ini',
  '.gitignore',
  'dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'makefile',
  'justfile',
  'pnpm-workspace.yaml',
]);

const LOCKFILE_TO_PM: Readonly<Record<string, string>> = {
  'package-lock.json': 'npm',
  'pnpm-lock.yaml': 'pnpm',
  'yarn.lock': 'yarn',
  'bun.lockb': 'bun',
  'bun.lock': 'bun',
  'cargo.lock': 'cargo',
  'poetry.lock': 'poetry',
  'pipfile.lock': 'pipenv',
  'uv.lock': 'uv',
  'go.sum': 'go',
  'composer.lock': 'composer',
  'gemfile.lock': 'bundler',
  'pubspec.lock': 'pub',
};

const NODE_FRAMEWORK_RULES: ReadonlyArray<{
  dep: string;
  name: string;
  category: FrameworkEvidence['category'];
}> = [
  { dep: 'react', name: 'React', category: 'frontend' },
  { dep: 'next', name: 'Next.js', category: 'fullstack' },
  { dep: 'ink', name: 'Ink', category: 'cli' },
  { dep: 'vue', name: 'Vue', category: 'frontend' },
  { dep: 'nuxt', name: 'Nuxt', category: 'fullstack' },
  { dep: '@angular/core', name: 'Angular', category: 'frontend' },
  { dep: 'svelte', name: 'Svelte', category: 'frontend' },
  { dep: 'express', name: 'Express', category: 'backend' },
  { dep: 'fastify', name: 'Fastify', category: 'backend' },
  { dep: '@nestjs/core', name: 'NestJS', category: 'backend' },
  { dep: 'vite', name: 'Vite', category: 'tooling' },
  { dep: 'vitest', name: 'Vitest', category: 'testing' },
  { dep: 'jest', name: 'Jest', category: 'testing' },
  { dep: 'typescript', name: 'TypeScript', category: 'tooling' },
];

const PYTHON_FRAMEWORK_RULES: ReadonlyArray<{
  dep: string;
  name: string;
  category: FrameworkEvidence['category'];
}> = [
  { dep: 'django', name: 'Django', category: 'fullstack' },
  { dep: 'flask', name: 'Flask', category: 'backend' },
  { dep: 'fastapi', name: 'FastAPI', category: 'backend' },
  { dep: 'pytest', name: 'Pytest', category: 'testing' },
  { dep: 'ruff', name: 'Ruff', category: 'tooling' },
  { dep: 'mypy', name: 'mypy', category: 'tooling' },
];

const RUST_FRAMEWORK_RULES: ReadonlyArray<{
  dep: string;
  name: string;
  category: FrameworkEvidence['category'];
}> = [
  { dep: 'tokio', name: 'Tokio', category: 'runtime' },
  { dep: 'axum', name: 'Axum', category: 'backend' },
  { dep: 'actix-web', name: 'Actix Web', category: 'backend' },
  { dep: 'serde', name: 'Serde', category: 'tooling' },
  { dep: 'clap', name: 'Clap', category: 'cli' },
];

function toPosix(relPath: string): string {
  return (relPath || '.').split(path.sep).join('/');
}

export function getCanonicalRootSync(cwd: string): string {
  const abs = path.resolve(cwd);
  try {
    return realpathSync.native(abs);
  } catch {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
}

export async function getCanonicalRootAsync(cwd: string): Promise<string> {
  const abs = path.resolve(cwd);
  try {
    return await realpath(abs);
  } catch {
    return abs;
  }
}

function normalizeOptions(options?: AnalyzeRepoOptions): NormalizedOptions {
  const excludeSet = new Set<string>(DEFAULT_EXCLUDED_DIRS);
  if (options?.excludeDirs) {
    for (const dir of options.excludeDirs) {
      const clean = dir.trim();
      if (clean) excludeSet.add(clean);
    }
  }
  return {
    maxDepth: Math.max(1, options?.maxDepth ?? DEFAULT_MAX_DEPTH),
    maxFiles: Math.max(1, options?.maxFiles ?? DEFAULT_MAX_FILES),
    maxImportFiles: Math.max(1, options?.maxImportFiles ?? DEFAULT_MAX_IMPORT_FILES),
    includeGit: options?.includeGit !== false,
    gitBinary: options?.gitBinary ?? 'git',
    excludeDirs: Array.from(excludeSet).sort(),
  };
}

export function buildCacheKey(
  canonicalRoot: string,
  options?: AnalyzeRepoOptions,
): string {
  const normalized = normalizeOptions(options);
  const canonicalParts = [
    `root=${canonicalRoot}`,
    `maxDepth=${normalized.maxDepth}`,
    `maxFiles=${normalized.maxFiles}`,
    `maxImportFiles=${normalized.maxImportFiles}`,
    `includeGit=${normalized.includeGit ? '1' : '0'}`,
    `gitBinary=${normalized.gitBinary}`,
    `excludeDirs=${normalized.excludeDirs.join(',')}`,
  ].join('|');
  return createHash('sha256').update(canonicalParts, 'utf8').digest('hex');
}

async function readBoundedUtf8(
  filePath: string,
  maxBytes: number,
): Promise<string | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > maxBytes) {
      return null;
    }
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

function classifyDirRole(name: string, depth: number): DirectoryRole {
  if (depth === 0) return 'root';
  const lower = name.toLowerCase();
  if (
    lower === 'src' ||
    lower === 'lib' ||
    lower === 'app' ||
    lower === 'cmd' ||
    lower === 'internal'
  ) {
    return 'source';
  }
  if (
    lower === 'test' ||
    lower === 'tests' ||
    lower === '__tests__' ||
    lower === 'spec'
  ) {
    return 'test';
  }
  if (lower === 'doc' || lower === 'docs' || lower === 'documentation') {
    return 'docs';
  }
  if (lower === 'config' || lower === 'configs' || lower === '.github') {
    return 'config';
  }
  if (lower === 'scripts' || lower === 'script' || lower === 'bin') {
    return 'scripts';
  }
  if (
    lower === 'assets' ||
    lower === 'public' ||
    lower === 'static' ||
    lower === 'images'
  ) {
    return 'assets';
  }
  if (
    lower === 'packages' ||
    lower === 'apps' ||
    lower === 'crates' ||
    lower === 'modules'
  ) {
    return 'packages';
  }
  return 'other';
}

function isTestFilePath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    lower.includes('/test/') ||
    lower.includes('/tests/') ||
    lower.startsWith('test/') ||
    lower.startsWith('tests/') ||
    /\.test\.[a-z]+$/.test(lower) ||
    /\.spec\.[a-z]+$/.test(lower) ||
    /_test\.(go|py|rs)$/.test(lower)
  );
}

function isDocFilePath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const base = path.posix.basename(lower);
  return (
    lower.endsWith('.md') ||
    lower.endsWith('.rst') ||
    lower.endsWith('.adoc') ||
    base === 'license' ||
    base === 'changelog'
  );
}

/**
 * Detects Trikly's own root `references/` folder holding cloned external repos
 * so external projects with their own `references/` or `src/references/` stay visible.
 */
async function shouldExcludeRootReferences(rootPath: string): Promise<boolean> {
  const refsPath = path.join(rootPath, 'references');
  try {
    const info = await lstat(refsPath);
    if (!info.isDirectory()) return false;
  } catch {
    return false;
  }

  const pkgRaw = await readBoundedUtf8(path.join(rootPath, 'package.json'), MAX_MANIFEST_BYTES);
  if (pkgRaw) {
    try {
      const parsed = JSON.parse(pkgRaw) as { name?: unknown };
      if (parsed.name === 'trikly') return true;
    } catch {
      // Fall through to clone check.
    }
  }

  try {
    const entries = await readdir(refsPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const gitInfo = await lstat(path.join(refsPath, entry.name, '.git'));
        if (gitInfo.isDirectory() || gitInfo.isFile()) {
          return true;
        }
      } catch {
        // Not a nested git repo.
      }
    }
  } catch {
    return false;
  }

  return false;
}

function globToRegex(glob: string, rootOnly: boolean): RegExp {
  let expr = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          expr += '(?:.*/)?';
          i += 2;
        } else {
          expr += '.*';
          i += 1;
        }
      } else {
        expr += '[^/]*';
      }
    } else if (ch === '?') {
      expr += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      expr += `\\${ch}`;
    } else {
      expr += ch;
    }
  }

  return rootOnly
    ? new RegExp(`^${expr}(?:/.*)?$`)
    : new RegExp(`(?:^|/)${expr}(?:/.*)?$`);
}

/**
 * Parses a subset of root `.gitignore` syntax:
 * - comments (`#`), negation (`!`)
 * - leading `/` or internal `/` (root-only) vs recursive pattern
 * - trailing `/` (directory-only)
 * - `*`, `**`, `?` globs
 * Note: nested `.gitignore` files and full POSIX character classes are not implemented.
 */
export function parseGitignoreContent(content: string): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    let negated = false;
    if (line.startsWith('!')) {
      negated = true;
      line = line.slice(1);
      if (!line) continue;
    }

    let dirOnly = false;
    if (line.endsWith('/')) {
      dirOnly = true;
      line = line.replace(/\/+$/, '');
      if (!line) continue;
    }

    const hasLeadingSlash = line.startsWith('/');
    if (hasLeadingSlash) {
      line = line.replace(/^\/+/, '');
    }
    const rootOnly = hasLeadingSlash || line.includes('/');
    if (!line) continue;

    try {
      rules.push({
        raw: rawLine.trim(),
        negated,
        dirOnly,
        rootOnly,
        regex: globToRegex(line, rootOnly),
      });
    } catch {
      // Ignore uncompilable pattern safely.
    }
  }
  return rules;
}

export function isIgnoredByGitignore(
  relPath: string,
  isDir: boolean,
  rules: ReadonlyArray<GitignoreRule>,
): boolean {
  const posix = toPosix(relPath).replace(/^\.\//, '');
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) {
      // Check if an ancestor dir matches a dirOnly rule when checking a file path
      const parts = posix.split('/');
      let ancestorMatched = false;
      for (let i = 1; i < parts.length; i++) {
        const ancestor = parts.slice(0, i).join('/');
        if (rule.regex.test(ancestor)) {
          ancestorMatched = true;
          break;
        }
      }
      if (!ancestorMatched) continue;
    } else if (!rule.regex.test(posix)) {
      continue;
    }
    ignored = !rule.negated;
  }
  return ignored;
}

async function loadRootGitignoreRules(rootPath: string): Promise<GitignoreRule[]> {
  const raw = await readBoundedUtf8(
    path.join(rootPath, '.gitignore'),
    MAX_GITIGNORE_BYTES,
  );
  return raw ? parseGitignoreContent(raw) : [];
}

/**
 * Computes a metadata-only structural fingerprint across the repository tree.
 * Covers file/directory creation, deletion, rename, size and mtime changes in
 * subdirectories (including nested manifests), `.gitignore`, `TRIKLY.md`, and
 * `.git/HEAD` / `.git/index`. Never reads file contents or sensitive files.
 */
export async function computeRepoFingerprint(
  cwd: string,
  options?: AnalyzeRepoOptions,
): Promise<string> {
  const rootPath = await getCanonicalRootAsync(cwd);
  const normalized = normalizeOptions(options);
  const excluded = new Set(normalized.excludeDirs);
  const excludeRootRefs = await shouldExcludeRootReferences(rootPath);
  const gitignoreRules = await loadRootGitignoreRules(rootPath);

  const hash = createHash('sha256');
  hash.update(rootPath);

  const visitedDirs = new Set<string>();
  let countedFiles = 0;

  const walkMeta = async (absDir: string, relDir: string, depth: number): Promise<void> => {
    let canonicalDir: string;
    try {
      canonicalDir = await realpath(absDir);
    } catch {
      return;
    }
    if (visitedDirs.has(canonicalDir)) return;
    const relFromRoot = path.relative(rootPath, canonicalDir);
    if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) return;
    visitedDirs.add(canonicalDir);

    let entries;
    try {
      entries = await readdir(canonicalDir, { withFileTypes: true });
    } catch {
      hash.update(`|dir_err:${relDir}`);
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (countedFiles >= normalized.maxFiles) {
        hash.update('|truncated');
        return;
      }
      const relPath = relDir === '.' ? entry.name : `${relDir}/${entry.name}`;
      const fullPath = path.join(canonicalDir, entry.name);

      if (entry.isDirectory()) {
        if (excluded.has(entry.name)) continue;
        if (depth === 0 && ROOT_ONLY_EXCLUDED_DIRS.has(entry.name)) continue;
        if (depth === 0 && entry.name === 'references' && excludeRootRefs) continue;
        if (isIgnoredByGitignore(relPath, true, gitignoreRules)) continue;
        if (depth >= normalized.maxDepth) {
          hash.update(`|dmax:${relPath}`);
          continue;
        }
        hash.update(`|d:${relPath}`);
        await walkMeta(fullPath, relPath, depth + 1);
        continue;
      }

      if (entry.isSymbolicLink()) {
        hash.update(`|l:${relPath}`);
        continue;
      }

      if (!entry.isFile()) continue;
      if (isSensitiveFilePath(relPath)) {
        // Track presence by path only; never stat/read sensitive contents.
        hash.update(`|s:${relPath}`);
        continue;
      }
      if (
        entry.name !== '.gitignore' &&
        isIgnoredByGitignore(relPath, false, gitignoreRules)
      ) {
        continue;
      }

      try {
        const info = await stat(fullPath);
        countedFiles += 1;
        hash.update(`|f:${relPath}:${info.size}:${Math.trunc(info.mtimeMs)}`);
      } catch {
        hash.update(`|f_err:${relPath}`);
      }
    }
  };

  await walkMeta(rootPath, '.', 0);

  for (const gitRel of ['.git/HEAD', '.git/index']) {
    try {
      const info = await stat(path.join(rootPath, gitRel));
      hash.update(`|${gitRel}:${info.size}:${Math.trunc(info.mtimeMs)}`);
    } catch {
      // Not a git repo or unreadable.
    }
  }

  return hash.digest('hex');
}

function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .replace(/\\t/g, '\t')
      .replace(/\\n/g, '\n');
  }
  return trimmed;
}

/**
 * Parses `git status --porcelain=v1 --branch` output in BOTH `-z` (NUL-delimited)
 * and standard newline-delimited formats, handling renames, copies, spaces, and
 * quoted paths accurately.
 */
export function parseGitPorcelainStatus(
  stdout: string,
): Omit<GitRepoInfo, 'available' | 'isRepo' | 'error'> {
  let branch: string | null = null;
  const modifiedFiles: string[] = [];
  const untrackedFiles: string[] = [];
  let hasConflicts = false;

  const conflictCodes = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
  const parseBranchHeader = (headerText: string): string | null => {
    const header = headerText.trim();
    if (header.startsWith('No commits yet on ')) {
      return header.slice('No commits yet on '.length).trim() || null;
    }
    if (header.startsWith('HEAD')) {
      return 'HEAD (detached)';
    }
    return header.split('...')[0]?.trim() || null;
  };

  if (stdout.includes('\0')) {
    const tokens = stdout.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token) continue;
      if (token.startsWith('## ')) {
        branch = parseBranchHeader(token.slice(3));
        continue;
      }
      if (token.length < 4) continue;
      const code = token.slice(0, 2);
      const filePath = token.slice(3);
      if (!filePath) continue;

      // In `-z` mode, rename/copy entries are followed by an extra NUL token for source path.
      if (code[0] === 'R' || code[0] === 'C') {
        i += 1;
      }

      if (code === '??') {
        untrackedFiles.push(filePath);
      } else {
        modifiedFiles.push(filePath);
        if (conflictCodes.has(code)) {
          hasConflicts = true;
        }
      }
    }
  } else {
    for (const line of stdout.split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith('## ')) {
        branch = parseBranchHeader(line.slice(3));
        continue;
      }
      if (line.length < 4) continue;
      const code = line.slice(0, 2);
      let fileField = line.slice(3);
      if ((code[0] === 'R' || code[0] === 'C') && fileField.includes(' -> ')) {
        const arrowIdx = fileField.lastIndexOf(' -> ');
        fileField = fileField.slice(arrowIdx + 4);
      }
      const file = unquoteGitPath(fileField);
      if (!file) continue;

      if (code === '??') {
        untrackedFiles.push(file);
      } else {
        modifiedFiles.push(file);
        if (conflictCodes.has(code)) {
          hasConflicts = true;
        }
      }
    }
  }

  return {
    branch,
    hasChanges: modifiedFiles.length > 0 || untrackedFiles.length > 0,
    hasConflicts,
    modifiedFiles: modifiedFiles.slice(0, 200),
    untrackedFiles: untrackedFiles.slice(0, 200),
  };
}

async function inspectGitReadOnly(
  rootPath: string,
  gitBinary: string,
): Promise<GitRepoInfo> {
  try {
    await execFileAsync(gitBinary, ['rev-parse', '--is-inside-work-tree'], {
      cwd: rootPath,
      windowsHide: true,
      timeout: 4000,
    });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const message = err instanceof Error ? err.message : String(err);
    if (code === 'ENOENT') {
      return {
        available: false,
        isRepo: false,
        branch: null,
        hasChanges: false,
        hasConflicts: false,
        modifiedFiles: [],
        untrackedFiles: [],
        error: 'git non disponibile nel PATH.',
      };
    }
    if (/not a git repository/i.test(message)) {
      return {
        available: true,
        isRepo: false,
        branch: null,
        hasChanges: false,
        hasConflicts: false,
        modifiedFiles: [],
        untrackedFiles: [],
      };
    }
    return {
      available: false,
      isRepo: false,
      branch: null,
      hasChanges: false,
      hasConflicts: false,
      modifiedFiles: [],
      untrackedFiles: [],
      error: redactSecrets(message.split('\n')[0] ?? message),
    };
  }

  try {
    const { stdout } = await execFileAsync(
      gitBinary,
      ['status', '--porcelain=v1', '--branch', '-z'],
      {
        cwd: rootPath,
        windowsHide: true,
        timeout: 4000,
        maxBuffer: 512 * 1024,
      },
    );
    const parsed = parseGitPorcelainStatus(stdout);
    return {
      available: true,
      isRepo: true,
      ...parsed,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      available: true,
      isRepo: true,
      branch: null,
      hasChanges: false,
      hasConflicts: false,
      modifiedFiles: [],
      untrackedFiles: [],
      error: redactSecrets(message.split('\n')[0] ?? message),
    };
  }
}

function addFramework(
  map: Map<string, FrameworkEvidence>,
  fw: FrameworkEvidence,
): void {
  if (!map.has(fw.name)) {
    map.set(fw.name, fw);
  }
}

export function parsePyprojectToml(content: string): {
  name?: string;
  deps: string[];
  hasWorkspaces: boolean;
} {
  let name: string | undefined;
  const deps = new Set<string>();
  let section = '';
  let hasWorkspaces = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch?.[1]) {
      section = secMatch[1].trim().toLowerCase();
      if (
        section === 'workspace' ||
        section.endsWith('.workspace') ||
        section.includes('workspace')
      ) {
        hasWorkspaces = true;
      }
      continue;
    }

    if ((section === 'project' || section === 'tool.poetry') && !name) {
      const nameMatch = line.match(/^name\s*=\s*["']([^"']+)["']/);
      if (nameMatch?.[1]) {
        name = nameMatch[1].trim();
      }
    }

    if (
      section === 'tool.poetry.dependencies' ||
      section === 'tool.poetry.group.dev.dependencies'
    ) {
      const depMatch = line.match(/^([A-Za-z0-9_.-]+)\s*=/);
      if (depMatch?.[1] && depMatch[1].toLowerCase() !== 'python') {
        deps.add(depMatch[1].toLowerCase());
      }
    }
  }

  // Extract quoted packages in PEP 621 `dependencies = [...]`
  const depsBlock = content.match(/dependencies\s*=\s*\[([\s\S]*?)\]/gi) ?? [];
  for (const block of depsBlock) {
    for (const m of block.matchAll(/["']([A-Za-z0-9_.-]+)/g)) {
      if (m[1]) deps.add(m[1].toLowerCase());
    }
  }

  return {
    name,
    deps: Array.from(deps),
    hasWorkspaces,
  };
}

function parseCargoToml(content: string): {
  name?: string;
  deps: string[];
  devDeps: string[];
  workspaces: string[];
} {
  let name: string | undefined;
  const deps = new Set<string>();
  const devDeps = new Set<string>();
  const workspaces: string[] = [];
  let section = '';

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch?.[1]) {
      section = secMatch[1].trim().toLowerCase();
      continue;
    }
    if (section === 'package' && !name) {
      const m = line.match(/^name\s*=\s*["']([^"']+)["']/);
      if (m?.[1]) name = m[1].trim();
    }
    if (section === 'dependencies') {
      const m = line.match(/^([A-Za-z0-9_-]+)\s*=/);
      if (m?.[1]) deps.add(m[1]);
    }
    if (section === 'dev-dependencies') {
      const m = line.match(/^([A-Za-z0-9_-]+)\s*=/);
      if (m?.[1]) devDeps.add(m[1]);
    }
  }

  const wsMatch = content.match(/\[workspace\][\s\S]*?members\s*=\s*\[([\s\S]*?)\]/i);
  if (wsMatch?.[1]) {
    for (const m of wsMatch[1].matchAll(/["']([^"']+)["']/g)) {
      if (m[1]) workspaces.push(m[1]);
    }
  }

  return {
    name,
    deps: Array.from(deps),
    devDeps: Array.from(devDeps),
    workspaces,
  };
}

function parseGoMod(content: string): { module?: string; deps: string[] } {
  let moduleName: string | undefined;
  const deps = new Set<string>();
  let inRequireBlock = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//')) continue;
    if (line.startsWith('module ') && !moduleName) {
      moduleName = line.slice('module '.length).trim();
      continue;
    }
    if (line === 'require (') {
      inRequireBlock = true;
      continue;
    }
    if (inRequireBlock) {
      if (line === ')') {
        inRequireBlock = false;
        continue;
      }
      const dep = line.split(/\s+/)[0];
      if (dep) deps.add(dep);
      continue;
    }
    if (line.startsWith('require ')) {
      const dep = line.slice('require '.length).trim().split(/\s+/)[0];
      if (dep) deps.add(dep);
    }
  }

  return { module: moduleName, deps: Array.from(deps) };
}

/**
 * Lightweight Maven pom.xml extractor.
 * Strips XML comments and nested sections (<parent>, <dependencies>,
 * <dependencyManagement>, <build>, <plugins>) before reading root <artifactId>.
 * Note: Not a full XML DOM parser.
 */
export function parsePomXml(content: string): { name?: string; deps: string[] } {
  const withoutComments = content.replace(/<!--[\s\S]*?-->/g, '');
  const rootOnly = withoutComments
    .replace(/<parent\b[^>]*>[\s\S]*?<\/parent>/gi, '')
    .replace(/<dependencyManagement\b[^>]*>[\s\S]*?<\/dependencyManagement>/gi, '')
    .replace(/<dependencies\b[^>]*>[\s\S]*?<\/dependencies>/gi, '')
    .replace(/<build\b[^>]*>[\s\S]*?<\/build>/gi, '')
    .replace(/<plugins\b[^>]*>[\s\S]*?<\/plugins>/gi, '')
    .replace(/<profiles\b[^>]*>[\s\S]*?<\/profiles>/gi, '');

  const rootArtifact = rootOnly
    .match(/<artifactId\s*>([^<]+)<\/artifactId\s*>/i)?.[1]
    ?.trim();

  const deps = new Set<string>();
  const depBlocks =
    withoutComments.match(/<dependency\b[^>]*>[\s\S]*?<\/dependency>/gi) ?? [];
  for (const block of depBlocks) {
    const group = block.match(/<groupId\s*>([^<]+)<\/groupId\s*>/i)?.[1]?.trim();
    const artifact = block
      .match(/<artifactId\s*>([^<]+)<\/artifactId\s*>/i)?.[1]
      ?.trim();
    if (artifact) {
      deps.add(group ? `${group}:${artifact}` : artifact);
    }
  }

  return { name: rootArtifact, deps: Array.from(deps) };
}

/**
 * Removes JS/TS line comments, block comments, and replaces string/template literal
 * contents with placeholders except when they are preserved as quoted import targets.
 * Uses a single-pass lexer so commented or stringified fake imports are ignored.
 */
export function extractRelativeImportsJsTs(content: string): string[] {
  const found = new Set<string>();
  const len = content.length;
  let i = 0;

  // Build comment-free code while recording string literal contents separately.
  let out = '';
  const stringValues: string[] = [];

  while (i < len) {
    const ch = content[i]!;
    const next = content[i + 1];

    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && content[i] !== '\n') i += 1;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(content[i] === '*' && content[i + 1] === '/')) {
        if (content[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }

    // String or template literal
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      let val = '';
      i += 1;
      while (i < len) {
        const sc = content[i]!;
        if (sc === '\\') {
          val += content[i + 1] ?? '';
          i += 2;
          continue;
        }
        if (sc === quote) {
          i += 1;
          break;
        }
        val += sc;
        i += 1;
      }
      const tokenIdx = stringValues.length;
      stringValues.push(val);
      out += `__STR_${tokenIdx}__`;
      continue;
    }

    out += ch;
    i += 1;
  }

  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?__STR_(\d+)__/g,
    /\brequire\(\s*__STR_(\d+)__\s*\)/g,
  ];
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(out)) !== null) {
      const idx = Number(m[1]);
      const spec = stringValues[idx];
      if (spec && spec.startsWith('.')) {
        found.add(spec);
      }
    }
  }
  return Array.from(found);
}

function resolveJsTsRelativeTarget(
  fromRelPath: string,
  specifier: string,
  knownFiles: Set<string>,
): string | null {
  const baseDir = path.posix.dirname(fromRelPath);
  const joined = path.posix.normalize(path.posix.join(baseDir, specifier));
  const candidates = [
    joined,
    joined.replace(/\.js$/, '.ts'),
    joined.replace(/\.js$/, '.tsx'),
    joined.replace(/\.jsx$/, '.tsx'),
    `${joined}.ts`,
    `${joined}.tsx`,
    `${joined}.js`,
    `${joined}/index.ts`,
    `${joined}/index.js`,
  ];
  for (const cand of candidates) {
    if (knownFiles.has(cand)) return cand;
  }
  return null;
}

function raceWithCallerSignal<T>(
  sharedPromise: Promise<T>,
  callerSignal: AbortSignal | undefined,
  onCallerAbort: () => void,
): Promise<T> {
  if (!callerSignal) {
    return sharedPromise;
  }
  if (callerSignal.aborted) {
    onCallerAbort();
    return Promise.reject(new AnalysisCancelledError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      onCallerAbort();
      reject(new AnalysisCancelledError());
    };
    callerSignal.addEventListener('abort', onAbort, { once: true });
    sharedPromise.then(
      (value) => {
        callerSignal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        callerSignal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export class RepoAnalyzer {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private readonly invalidationEpochs = new Map<string, number>();
  private globalEpoch = 0;

  private getRootEpoch(rootPath: string): number {
    return this.globalEpoch + (this.invalidationEpochs.get(rootPath) ?? 0);
  }

  public getCached(
    cwd: string,
    options?: AnalyzeRepoOptions,
  ): RepoAnalysisResult | null {
    const canonicalRoot = getCanonicalRootSync(cwd);
    if (options) {
      const key = buildCacheKey(canonicalRoot, options);
      return this.cache.get(key)?.result ?? null;
    }
    let latest: CacheEntry | null = null;
    for (const entry of this.cache.values()) {
      if (entry.rootPath === canonicalRoot) {
        if (!latest || entry.storedAt > latest.storedAt) {
          latest = entry;
        }
      }
    }
    return latest ? latest.result : null;
  }

  public invalidate(
    cwd: string,
    reason = 'manual',
    events?: EngineEventBus,
  ): void {
    const targetAbs = getCanonicalRootSync(cwd);
    this.invalidationEpochs.set(
      targetAbs,
      (this.invalidationEpochs.get(targetAbs) ?? 0) + 1,
    );
    let removed = false;
    for (const [key, entry] of this.cache.entries()) {
      if (entry.rootPath === targetAbs) {
        this.cache.delete(key);
        removed = true;
      }
    }
    if (removed) {
      events?.emit('analysis:cache_invalidated', { rootPath: targetAbs, reason });
    }
  }

  public clearCache(): void {
    this.globalEpoch += 1;
    this.cache.clear();
  }

  public async analyze(
    cwd: string,
    options?: AnalyzeRepoOptions,
  ): Promise<RepoAnalysisResult> {
    const rootPath = getCanonicalRootSync(cwd);
    const normalized = normalizeOptions(options);
    const cacheKey = buildCacheKey(rootPath, options);
    const events = options?.events;
    const ttlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;

    if (options?.signal?.aborted) {
      events?.emit('analysis:cancelled', { rootPath, scannedFiles: 0 });
      throw new AnalysisCancelledError();
    }

    // Synchronous single-flight check BEFORE awaiting fingerprint so concurrent
    // callers deterministically share a single scan without double work.
    if (!options?.forceRefresh) {
      const existing = this.inFlight.get(cacheKey);
      if (existing) {
        const subToken = Symbol('subscriber');
        existing.subscribers.add(subToken);
        try {
          return await raceWithCallerSignal(
            existing.promise,
            options?.signal,
            () => {
              existing.subscribers.delete(subToken);
              events?.emit('analysis:cancelled', { rootPath, scannedFiles: 0 });
              if (existing.subscribers.size === 0) {
                existing.internalController.abort();
              }
            },
          );
        } finally {
          existing.subscribers.delete(subToken);
        }
      }
    }

    const internalController = new AbortController();
    const subToken = Symbol('owner');
    const subscribers = new Set<symbol>([subToken]);
    const startedAt = Date.now();
    const startEpoch = this.getRootEpoch(rootPath);

    const runPromise = (async (): Promise<RepoAnalysisResult> => {
      const fingerprint = await computeRepoFingerprint(rootPath, options);

      if (!options?.forceRefresh) {
        const cached = this.cache.get(cacheKey);
        if (cached) {
          const ageMs = Date.now() - cached.storedAt;
          if (ageMs <= ttlMs && cached.fingerprint === fingerprint) {
            events?.emit('analysis:cache_hit', { rootPath, ageMs });
            return {
              ...cached.result,
              analysisMetadata: {
                ...cached.result.analysisMetadata,
                fromCache: true,
              },
            };
          }
          const reason = ageMs > ttlMs ? 'ttl_expired' : 'fingerprint_changed';
          this.cache.delete(cacheKey);
          events?.emit('analysis:cache_invalidated', { rootPath, reason });
        }
      }

      return this.runAnalysisWithRetry(
        rootPath,
        normalized,
        cacheKey,
        startedAt,
        startEpoch,
        fingerprint,
        internalController.signal,
        options,
      );
    })().finally(() => {
      if (this.inFlight.get(cacheKey)?.promise === runPromise) {
        this.inFlight.delete(cacheKey);
      }
    });

    if (!options?.forceRefresh) {
      this.inFlight.set(cacheKey, {
        cacheKey,
        rootPath,
        internalController,
        promise: runPromise,
        subscribers,
      });
    }

    try {
      return await raceWithCallerSignal(runPromise, options?.signal, () => {
        subscribers.delete(subToken);
        events?.emit('analysis:cancelled', { rootPath, scannedFiles: 0 });
        if (subscribers.size === 0) {
          internalController.abort();
        }
      });
    } finally {
      subscribers.delete(subToken);
    }
  }

  private async runAnalysisWithRetry(
    rootPath: string,
    normalized: NormalizedOptions,
    cacheKey: string,
    startedAt: number,
    startEpoch: number,
    initialFingerprint: string,
    signal: AbortSignal,
    options?: AnalyzeRepoOptions,
  ): Promise<RepoAnalysisResult> {
    let fingerprintBefore = initialFingerprint;
    let attempt = 0;

    while (true) {
      const result = await this.executeSingleScan(
        rootPath,
        normalized,
        startedAt,
        fingerprintBefore,
        signal,
        options,
      );

      if (options?.onBeforeFinalizeHook) {
        await options.onBeforeFinalizeHook();
      }

      const fingerprintAfter = await computeRepoFingerprint(rootPath, options);
      if (fingerprintAfter === fingerprintBefore) {
        if (
          !result.analysisMetadata.partial &&
          this.getRootEpoch(rootPath) === startEpoch
        ) {
          const existing = this.cache.get(cacheKey);
          // Never allow an older/slower scan to overwrite a fresher cached result.
          if (!existing || existing.startedAt <= startedAt) {
            this.cache.set(cacheKey, {
              rootPath,
              result,
              storedAt: Date.now(),
              startedAt,
              fingerprint: fingerprintAfter,
            });
          }
        }
        return result;
      }

      if (attempt < MAX_MID_SCAN_RETRIES) {
        attempt += 1;
        fingerprintBefore = fingerprintAfter;
        continue;
      }

      // Still changing mid-scan after retry: return explicitly marked partial result & do not cache.
      const unstableReasons = [
        ...result.analysisMetadata.truncationReasons,
        'concurrent_modification_during_scan',
      ];
      return {
        ...result,
        warnings: [
          ...result.warnings,
          'Repository modificato durante la scansione: risultato non salvato in cache.',
        ],
        analysisMetadata: {
          ...result.analysisMetadata,
          partial: true,
          truncationReasons: unstableReasons,
          fingerprint: fingerprintAfter,
          fromCache: false,
        },
      };
    }
  }

  private async executeSingleScan(
    rootPath: string,
    normalized: NormalizedOptions,
    startedAt: number,
    fingerprint: string,
    signal: AbortSignal,
    options?: AnalyzeRepoOptions,
  ): Promise<RepoAnalysisResult> {
    const events = options?.events;
    const maxDepth = normalized.maxDepth;
    const maxFiles = normalized.maxFiles;

    events?.emit('analysis:started', { rootPath });

    let scannedFilesCount = 0;
    let scannedDirsCount = 0;
    let skippedEntries = 0;
    let partial = false;
    const truncationReasons: string[] = [];
    const warnings: string[] = [];
    const sensitiveFilesDetected: string[] = [];
    const files: ScannedFile[] = [];

    const checkCancelled = (): void => {
      if (signal.aborted) {
        throw new AnalysisCancelledError();
      }
    };

    try {
      const excluded = new Set(normalized.excludeDirs);
      const excludeRootRefs = await shouldExcludeRootReferences(rootPath);
      const gitignoreRules = await loadRootGitignoreRules(rootPath);

      const visitedDirs = new Set<string>();
      const rootNode: DirectoryNode = {
        name: path.basename(rootPath) || rootPath,
        path: '.',
        role: 'root',
        fileCount: 0,
        children: [],
      };

      const walk = async (
        absDir: string,
        relDir: string,
        depth: number,
        treeNode: DirectoryNode,
      ): Promise<void> => {
        checkCancelled();

        let canonicalDir: string;
        try {
          canonicalDir = await realpath(absDir);
        } catch {
          skippedEntries += 1;
          return;
        }
        if (visitedDirs.has(canonicalDir)) {
          return;
        }
        const dirRelFromRoot = path.relative(rootPath, canonicalDir);
        if (dirRelFromRoot.startsWith('..') || path.isAbsolute(dirRelFromRoot)) {
          skippedEntries += 1;
          return;
        }
        visitedDirs.add(canonicalDir);
        scannedDirsCount += 1;

        let entries;
        try {
          entries = await readdir(canonicalDir, { withFileTypes: true });
        } catch (err: unknown) {
          skippedEntries += 1;
          const code = (err as NodeJS.ErrnoException)?.code ?? 'ERR';
          warnings.push(`Directory non accessibile (${relDir}): ${code}`);
          return;
        }

        entries.sort((a, b) => a.name.localeCompare(b.name));

        for (const entry of entries) {
          checkCancelled();
          if (scannedFilesCount >= maxFiles) {
            partial = true;
            if (!truncationReasons.includes(`maxFiles:${maxFiles}`)) {
              truncationReasons.push(`maxFiles:${maxFiles}`);
            }
            return;
          }

          const relPath = relDir === '.' ? entry.name : `${relDir}/${entry.name}`;
          const fullPath = path.join(canonicalDir, entry.name);

          if (entry.isSymbolicLink()) {
            try {
              const targetReal = await realpath(fullPath);
              const relFromRoot = path.relative(rootPath, targetReal);
              if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
                skippedEntries += 1;
                warnings.push(`Symlink esterno ignorato: ${relPath}`);
                continue;
              }
              const targetInfo = await lstat(targetReal);
              if (targetInfo.isDirectory()) {
                skippedEntries += 1;
                continue;
              }
              const targetRelPosix = toPosix(relFromRoot);
              if (isSensitiveFilePath(relPath) || isSensitiveFilePath(targetRelPosix)) {
                sensitiveFilesDetected.push(relPath);
                continue;
              }
              scannedFilesCount += 1;
              treeNode.fileCount += 1;
              files.push({
                relPath,
                absPath: targetReal,
                size: targetInfo.size,
                ext: path.extname(entry.name).toLowerCase(),
                base: entry.name.toLowerCase(),
              });
            } catch {
              skippedEntries += 1;
            }
            continue;
          }

          if (entry.isDirectory()) {
            if (excluded.has(entry.name)) continue;
            if (depth === 0 && ROOT_ONLY_EXCLUDED_DIRS.has(entry.name)) continue;
            if (depth === 0 && entry.name === 'references' && excludeRootRefs) {
              continue;
            }
            if (isIgnoredByGitignore(relPath, true, gitignoreRules)) {
              continue;
            }
            if (depth >= maxDepth) {
              partial = true;
              if (!truncationReasons.includes(`maxDepth:${maxDepth}`)) {
                truncationReasons.push(`maxDepth:${maxDepth}`);
              }
              skippedEntries += 1;
              continue;
            }
            const childNode: DirectoryNode = {
              name: entry.name,
              path: relPath,
              role: classifyDirRole(entry.name, depth + 1),
              fileCount: 0,
              children: depth < 2 ? [] : undefined,
            };
            if (treeNode.children) {
              treeNode.children.push(childNode);
            }
            await walk(fullPath, relPath, depth + 1, childNode);
            treeNode.fileCount += childNode.fileCount;
            continue;
          }

          if (!entry.isFile()) {
            continue;
          }

          if (isSensitiveFilePath(relPath)) {
            sensitiveFilesDetected.push(relPath);
            continue;
          }
          if (
            entry.name !== '.gitignore' &&
            isIgnoredByGitignore(relPath, false, gitignoreRules)
          ) {
            continue;
          }

          try {
            const info = await stat(fullPath);
            scannedFilesCount += 1;
            treeNode.fileCount += 1;
            files.push({
              relPath,
              absPath: fullPath,
              size: info.size,
              ext: path.extname(entry.name).toLowerCase(),
              base: entry.name.toLowerCase(),
            });

            if (scannedFilesCount % 250 === 0) {
              events?.emit('analysis:progress', {
                rootPath,
                scannedFiles: scannedFilesCount,
                scannedDirectories: scannedDirsCount,
                stage: 'scanning',
              });
            }
          } catch {
            skippedEntries += 1;
          }
        }
      };

      await walk(rootPath, '.', 0, rootNode);
      events?.emit('analysis:progress', {
        rootPath,
        scannedFiles: scannedFilesCount,
        scannedDirectories: scannedDirsCount,
        stage: 'analyzing_manifests',
      });

      const manifests: ManifestInfo[] = [];
      const packageManagers = new Set<string>();
      const frameworks = new Map<string, FrameworkEvidence>();
      const runtimeDeps = new Set<string>();
      const devDeps = new Set<string>();
      const scripts: Record<string, string> = {};
      const entryPoints = new Set<string>();
      const configFiles: string[] = [];
      const docFiles: string[] = [];
      const importantFiles: ImportantFileEntry[] = [];
      const sourceDirs = new Set<string>();
      const testDirs = new Set<string>();

      let projectName = path.basename(rootPath) || 'unknown';
      let projectNameSource: RepoAnalysisResult['projectNameSource'] = 'directory';
      let description: string | null = null;
      let hasWorkspaces = false;

      const knownFilesSet = new Set(files.map((f) => f.relPath));

      for (const file of files) {
        checkCancelled();
        const isRootFile = !file.relPath.includes('/');

        const pmFromLock = LOCKFILE_TO_PM[file.base];
        if (pmFromLock) packageManagers.add(pmFromLock);

        if (
          CONFIG_FILENAMES.has(file.base) ||
          file.base.endsWith('.config.ts') ||
          file.base.endsWith('.config.js')
        ) {
          configFiles.push(file.relPath);
          if (isRootFile) {
            importantFiles.push({
              path: file.relPath,
              category: 'config',
              reason: 'configurazione principale',
            });
          }
        }
        if (isDocFilePath(file.relPath)) {
          docFiles.push(file.relPath);
          if (isRootFile && file.base.startsWith('readme')) {
            importantFiles.push({
              path: file.relPath,
              category: 'docs',
              reason: 'documentazione root',
            });
          } else if (file.base === 'trikly.md') {
            importantFiles.push({
              path: file.relPath,
              category: 'docs',
              reason: 'memoria progetto TRIKLY.md',
            });
          }
        }

        const topDir = file.relPath.split('/')[0];
        if (topDir && file.relPath.includes('/')) {
          const role = classifyDirRole(topDir, 1);
          if (role === 'source' || role === 'packages') sourceDirs.add(topDir);
          if (role === 'test') testDirs.add(topDir);
        }
        if (isTestFilePath(file.relPath)) {
          const dir = path.posix.dirname(file.relPath);
          if (dir !== '.') testDirs.add(dir);
        }

        if (file.base === 'package.json') {
          packageManagers.add('npm');
          const raw = await readBoundedUtf8(file.absPath, MAX_MANIFEST_BYTES);
          if (!raw) {
            manifests.push({
              path: file.relPath,
              ecosystem: 'node',
              parsed: false,
              note: 'illeggibile o troppo grande',
            });
            continue;
          }
          try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            const pkgName =
              typeof parsed.name === 'string' && parsed.name.trim()
                ? parsed.name.trim()
                : undefined;
            const modType: ManifestInfo['moduleType'] =
              parsed.type === 'module'
                ? 'esm'
                : parsed.type === 'commonjs'
                  ? 'commonjs'
                  : 'unknown';
            const ws = Array.isArray(parsed.workspaces)
              ? parsed.workspaces.filter((w): w is string => typeof w === 'string')
              : parsed.workspaces &&
                  typeof parsed.workspaces === 'object' &&
                  Array.isArray((parsed.workspaces as { packages?: unknown }).packages)
                ? (parsed.workspaces as { packages: unknown[] }).packages.filter(
                    (w): w is string => typeof w === 'string',
                  )
                : [];
            if (ws.length > 0) hasWorkspaces = true;

            manifests.push({
              path: file.relPath,
              ecosystem: 'node',
              parsed: true,
              name: pkgName,
              moduleType: modType,
              workspaces: ws.length > 0 ? ws : undefined,
            });
            importantFiles.push({
              path: file.relPath,
              category: 'manifest',
              reason: 'manifest Node.js',
            });

            if (isRootFile) {
              if (pkgName) {
                projectName = pkgName;
                projectNameSource = 'manifest';
              }
              if (typeof parsed.description === 'string' && parsed.description.trim()) {
                description = parsed.description.trim();
              }
              if (typeof parsed.main === 'string') entryPoints.add(parsed.main);
              if (typeof parsed.module === 'string') entryPoints.add(parsed.module);
              if (typeof parsed.bin === 'string') {
                entryPoints.add(parsed.bin);
              } else if (parsed.bin && typeof parsed.bin === 'object') {
                for (const v of Object.values(parsed.bin as Record<string, unknown>)) {
                  if (typeof v === 'string') entryPoints.add(v);
                }
              }
              if (parsed.scripts && typeof parsed.scripts === 'object') {
                for (const [k, v] of Object.entries(
                  parsed.scripts as Record<string, unknown>,
                )) {
                  if (typeof v === 'string') scripts[k] = v;
                }
              }
            }

            const depsObj =
              parsed.dependencies && typeof parsed.dependencies === 'object'
                ? (parsed.dependencies as Record<string, unknown>)
                : {};
            const devDepsObj =
              parsed.devDependencies && typeof parsed.devDependencies === 'object'
                ? (parsed.devDependencies as Record<string, unknown>)
                : {};
            for (const d of Object.keys(depsObj)) runtimeDeps.add(d);
            for (const d of Object.keys(devDepsObj)) devDeps.add(d);

            const allPkgDeps = new Set([
              ...Object.keys(depsObj),
              ...Object.keys(devDepsObj),
            ]);
            for (const rule of NODE_FRAMEWORK_RULES) {
              if (allPkgDeps.has(rule.dep)) {
                addFramework(frameworks, {
                  name: rule.name,
                  category: rule.category,
                  evidence: `${file.relPath} (${rule.dep})`,
                });
              }
            }
          } catch {
            manifests.push({
              path: file.relPath,
              ecosystem: 'node',
              parsed: false,
              note: 'JSON non valido',
            });
          }
          continue;
        }

        if (file.base === 'pyproject.toml') {
          const raw = await readBoundedUtf8(file.absPath, MAX_MANIFEST_BYTES);
          if (!raw) {
            manifests.push({ path: file.relPath, ecosystem: 'python', parsed: false });
            continue;
          }
          const py = parsePyprojectToml(raw);
          if (py.hasWorkspaces) hasWorkspaces = true;
          manifests.push({
            path: file.relPath,
            ecosystem: 'python',
            parsed: true,
            name: py.name,
          });
          importantFiles.push({
            path: file.relPath,
            category: 'manifest',
            reason: 'manifest Python',
          });
          if (isRootFile && py.name && projectNameSource !== 'manifest') {
            projectName = py.name;
            projectNameSource = 'manifest';
          }
          for (const d of py.deps) {
            runtimeDeps.add(d);
            for (const rule of PYTHON_FRAMEWORK_RULES) {
              if (d === rule.dep) {
                addFramework(frameworks, {
                  name: rule.name,
                  category: rule.category,
                  evidence: `${file.relPath} (${d})`,
                });
              }
            }
          }
          continue;
        }

        if (file.base === 'requirements.txt') {
          const raw = await readBoundedUtf8(file.absPath, MAX_MANIFEST_BYTES);
          if (!raw) continue;
          for (const line of raw.split(/\r?\n/)) {
            const clean = line.trim().split('#')[0]?.trim() ?? '';
            if (!clean || clean.startsWith('-')) continue;
            const pkg = clean.split(/[<>=!~[;]/)[0]?.trim().toLowerCase();
            if (pkg) {
              runtimeDeps.add(pkg);
              for (const rule of PYTHON_FRAMEWORK_RULES) {
                if (pkg === rule.dep) {
                  addFramework(frameworks, {
                    name: rule.name,
                    category: rule.category,
                    evidence: `${file.relPath} (${pkg})`,
                  });
                }
              }
            }
          }
          manifests.push({ path: file.relPath, ecosystem: 'python', parsed: true });
          packageManagers.add('pip');
          continue;
        }

        if (file.base === 'setup.py' || file.base === 'pipfile') {
          manifests.push({
            path: file.relPath,
            ecosystem: 'python',
            parsed: false,
            note: 'rilevato senza esecuzione/parsing completo',
          });
          continue;
        }

        if (file.base === 'cargo.toml') {
          packageManagers.add('cargo');
          const raw = await readBoundedUtf8(file.absPath, MAX_MANIFEST_BYTES);
          if (!raw) {
            manifests.push({ path: file.relPath, ecosystem: 'rust', parsed: false });
            continue;
          }
          const cargo = parseCargoToml(raw);
          if (cargo.workspaces.length > 0) hasWorkspaces = true;
          manifests.push({
            path: file.relPath,
            ecosystem: 'rust',
            parsed: true,
            name: cargo.name,
            workspaces: cargo.workspaces.length > 0 ? cargo.workspaces : undefined,
          });
          importantFiles.push({
            path: file.relPath,
            category: 'manifest',
            reason: 'manifest Rust',
          });
          if (isRootFile && cargo.name && projectNameSource !== 'manifest') {
            projectName = cargo.name;
            projectNameSource = 'manifest';
          }
          for (const d of cargo.deps) {
            runtimeDeps.add(d);
            for (const rule of RUST_FRAMEWORK_RULES) {
              if (d === rule.dep) {
                addFramework(frameworks, {
                  name: rule.name,
                  category: rule.category,
                  evidence: `${file.relPath} (${d})`,
                });
              }
            }
          }
          for (const d of cargo.devDeps) devDeps.add(d);
          continue;
        }

        if (file.base === 'go.mod') {
          packageManagers.add('go');
          const raw = await readBoundedUtf8(file.absPath, MAX_MANIFEST_BYTES);
          if (!raw) {
            manifests.push({ path: file.relPath, ecosystem: 'go', parsed: false });
            continue;
          }
          const goMod = parseGoMod(raw);
          manifests.push({
            path: file.relPath,
            ecosystem: 'go',
            parsed: true,
            name: goMod.module,
          });
          importantFiles.push({
            path: file.relPath,
            category: 'manifest',
            reason: 'manifest Go',
          });
          if (isRootFile && goMod.module && projectNameSource !== 'manifest') {
            projectName = goMod.module;
            projectNameSource = 'manifest';
          }
          for (const d of goMod.deps) {
            runtimeDeps.add(d);
            if (d.includes('gin-gonic/gin')) {
              addFramework(frameworks, {
                name: 'Gin',
                category: 'backend',
                evidence: `${file.relPath} (${d})`,
              });
            } else if (d.includes('gofiber/fiber')) {
              addFramework(frameworks, {
                name: 'Fiber',
                category: 'backend',
                evidence: `${file.relPath} (${d})`,
              });
            }
          }
          continue;
        }

        if (file.base === 'pom.xml') {
          packageManagers.add('maven');
          const raw = await readBoundedUtf8(file.absPath, MAX_MANIFEST_BYTES);
          if (!raw) {
            manifests.push({ path: file.relPath, ecosystem: 'java', parsed: false });
            continue;
          }
          const pom = parsePomXml(raw);
          manifests.push({
            path: file.relPath,
            ecosystem: 'java',
            parsed: true,
            name: pom.name,
          });
          importantFiles.push({
            path: file.relPath,
            category: 'manifest',
            reason: 'manifest Maven',
          });
          if (isRootFile && pom.name && projectNameSource !== 'manifest') {
            projectName = pom.name;
            projectNameSource = 'manifest';
          }
          for (const d of pom.deps) {
            runtimeDeps.add(d);
            if (d.includes('spring')) {
              addFramework(frameworks, {
                name: 'Spring',
                category: 'backend',
                evidence: `${file.relPath} (${d})`,
              });
            }
          }
          continue;
        }

        if (file.base === 'build.gradle' || file.base === 'build.gradle.kts') {
          packageManagers.add('gradle');
          manifests.push({
            path: file.relPath,
            ecosystem: file.base.endsWith('.kts') ? 'kotlin' : 'java',
            parsed: false,
            note: 'rilevato senza parsing Groovy/Kotlin DSL',
          });
          continue;
        }

        if (file.base === 'composer.json') {
          packageManagers.add('composer');
          manifests.push({
            path: file.relPath,
            ecosystem: 'php',
            parsed: false,
            note: 'solo rilevamento',
          });
          continue;
        }
        if (file.base === 'gemfile') {
          packageManagers.add('bundler');
          manifests.push({
            path: file.relPath,
            ecosystem: 'ruby',
            parsed: false,
            note: 'solo rilevamento',
          });
          continue;
        }
        if (file.base === 'package.swift') {
          packageManagers.add('swiftpm');
          manifests.push({
            path: file.relPath,
            ecosystem: 'swift',
            parsed: false,
            note: 'solo rilevamento',
          });
          continue;
        }
        if (file.base === 'pubspec.yaml') {
          packageManagers.add('pub');
          manifests.push({
            path: file.relPath,
            ecosystem: 'dart',
            parsed: false,
            note: 'solo rilevamento',
          });
          continue;
        }
        if (file.ext === '.csproj' || file.ext === '.sln') {
          packageManagers.add('dotnet');
          manifests.push({
            path: file.relPath,
            ecosystem: 'dotnet',
            parsed: false,
            note: 'solo rilevamento',
          });
          continue;
        }
        if (file.base === 'pnpm-workspace.yaml') {
          hasWorkspaces = true;
          packageManagers.add('pnpm');
        }
      }

      const conventionalEntries = [
        'src/index.ts',
        'src/index.tsx',
        'src/index.js',
        'src/cli.ts',
        'src/cli.tsx',
        'src/main.ts',
        'src/main.rs',
        'src/lib.rs',
        'main.py',
        'app.py',
        'main.go',
      ];
      for (const candidate of conventionalEntries) {
        if (knownFilesSet.has(candidate)) {
          entryPoints.add(candidate);
        }
      }
      for (const ep of entryPoints) {
        if (!importantFiles.some((f) => f.path === ep)) {
          importantFiles.push({
            path: ep,
            category: 'entry_point',
            reason: 'entry point rilevato',
          });
        }
      }

      const langBuckets = new Map<string, { fileCount: number; totalBytes: number }>();
      let totalCodeBytes = 0;
      for (const file of files) {
        const lang = EXTENSION_LANGUAGE_MAP[file.ext];
        if (!lang) continue;
        const current = langBuckets.get(lang) ?? { fileCount: 0, totalBytes: 0 };
        current.fileCount += 1;
        current.totalBytes += file.size;
        langBuckets.set(lang, current);
        totalCodeBytes += file.size;
      }

      const sortedLangs = Array.from(langBuckets.entries())
        .map(([name, statItem]) => ({
          name,
          fileCount: statItem.fileCount,
          totalBytes: statItem.totalBytes,
          percentage:
            totalCodeBytes > 0
              ? Math.round((statItem.totalBytes / totalCodeBytes) * 1000) / 10
              : 0,
        }))
        .sort((a, b) => b.totalBytes - a.totalBytes || b.fileCount - a.fileCount);

      const languages: LanguageStat[] = sortedLangs.map((item, idx) => ({
        ...item,
        role: idx === 0 ? 'primary' : 'secondary',
      }));

      const projectType: ProjectType = hasWorkspaces
        ? 'monorepo'
        : manifests.filter((m) => m.parsed).length > 1 &&
            new Set(manifests.map((m) => path.posix.dirname(m.path))).size > 1
          ? 'multi-package'
          : entryPoints.size > 0
            ? 'application'
            : manifests.length > 0
              ? 'library'
              : 'unknown';

      // Lightweight static JS/TS relative import relations with explicit truncation metadata
      const allJsTsCandidates = files.filter(
        (f) =>
          (f.ext === '.ts' ||
            f.ext === '.tsx' ||
            f.ext === '.js' ||
            f.ext === '.jsx' ||
            f.ext === '.mjs') &&
          !isTestFilePath(f.relPath),
      );
      const totalCandidateCount = allJsTsCandidates.length;
      const jsTsFiles = allJsTsCandidates.slice(0, normalized.maxImportFiles);
      const importTruncationReasons: string[] = [];
      let importsTruncated = false;

      if (totalCandidateCount > normalized.maxImportFiles) {
        importsTruncated = true;
        importTruncationReasons.push(`maxImportFiles:${normalized.maxImportFiles}`);
      }

      const edges: ModuleEdge[] = [];
      const incoming = new Map<string, number>();
      const outgoing = new Map<string, number>();
      let analyzedFileCount = 0;

      for (const file of jsTsFiles) {
        checkCancelled();
        const raw = await readBoundedUtf8(file.absPath, MAX_SOURCE_IMPORT_BYTES);
        if (!raw) {
          importsTruncated = true;
          if (!importTruncationReasons.includes(`maxSourceImportBytes:${MAX_SOURCE_IMPORT_BYTES}`)) {
            importTruncationReasons.push(`maxSourceImportBytes:${MAX_SOURCE_IMPORT_BYTES}`);
          }
          continue;
        }
        analyzedFileCount += 1;
        const specs = extractRelativeImportsJsTs(raw);
        for (const spec of specs) {
          const target = resolveJsTsRelativeTarget(
            file.relPath,
            spec,
            knownFilesSet,
          );
          if (!target || target === file.relPath) continue;
          edges.push({ from: file.relPath, to: target });
          outgoing.set(file.relPath, (outgoing.get(file.relPath) ?? 0) + 1);
          incoming.set(target, (incoming.get(target) ?? 0) + 1);
        }
      }

      const centralModules = Array.from(
        new Set([...incoming.keys(), ...outgoing.keys()]),
      )
        .map((modPath) => ({
          path: modPath,
          incomingCount: incoming.get(modPath) ?? 0,
          outgoingCount: outgoing.get(modPath) ?? 0,
        }))
        .sort(
          (a, b) =>
            b.incomingCount - a.incomingCount || b.outgoingCount - a.outgoingCount,
        )
        .slice(0, 10);

      const detectedLangNames = languages.map((l) => l.name);
      const analyzedLanguages =
        analyzedFileCount > 0
          ? detectedLangNames.filter((n) => n === 'TypeScript' || n === 'JavaScript')
          : [];
      const unsupportedLanguages = detectedLangNames.filter(
        (n) => n !== 'TypeScript' && n !== 'JavaScript',
      );

      const gitInfo: GitRepoInfo = !normalized.includeGit
        ? {
            available: false,
            isRepo: false,
            branch: null,
            hasChanges: false,
            hasConflicts: false,
            modifiedFiles: [],
            untrackedFiles: [],
          }
        : await inspectGitReadOnly(rootPath, normalized.gitBinary);

      const durationMs = Date.now() - startedAt;
      const result: RepoAnalysisResult = {
        rootPath,
        projectName,
        projectNameSource,
        projectType,
        description,
        languages,
        frameworks: Array.from(frameworks.values()),
        packageManagers: Array.from(packageManagers).sort(),
        manifests,
        entryPoints: Array.from(entryPoints).sort(),
        sourceDirectories: Array.from(sourceDirs).sort(),
        testDirectories: Array.from(testDirs).sort(),
        configurationFiles: configFiles.slice(0, 50),
        documentationFiles: docFiles.slice(0, 50),
        dependencySummary: {
          runtime: Array.from(runtimeDeps).sort().slice(0, 80),
          development: Array.from(devDeps).sort().slice(0, 80),
          totalCount: runtimeDeps.size + devDeps.size,
        },
        scripts,
        gitInfo,
        directoryTree: rootNode,
        importantFiles: importantFiles.slice(0, 40),
        sensitiveFilesDetected: sensitiveFilesDetected.slice(0, 50),
        moduleRelations: {
          analyzedLanguages,
          unsupportedLanguages,
          analyzedFileCount,
          totalCandidateCount,
          truncated: importsTruncated,
          truncationReasons: importTruncationReasons,
          edges: edges.slice(0, 200),
          centralModules,
        },
        warnings,
        analysisMetadata: {
          analyzedAt: new Date().toISOString(),
          durationMs,
          scannedFiles: scannedFilesCount,
          scannedDirectories: scannedDirsCount,
          skippedEntries,
          partial,
          truncationReasons,
          fingerprint,
          fromCache: false,
        },
      };

      events?.emit('analysis:completed', {
        rootPath,
        projectName,
        fileCount: scannedFilesCount,
        partial,
        durationMs,
      });

      return result;
    } catch (err: unknown) {
      if (err instanceof AnalysisCancelledError || signal.aborted) {
        throw err instanceof AnalysisCancelledError
          ? err
          : new AnalysisCancelledError();
      }
      const message = redactSecrets(err instanceof Error ? err.message : String(err));
      events?.emit('analysis:failed', { rootPath, error: message });
      throw err;
    }
  }
}

export const defaultRepoAnalyzer = new RepoAnalyzer();
