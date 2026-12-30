import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface SkillInfo {
  name: string;
  description: string;
  triggers: string[];
  instructions: string;
  sourceFile: string;
  dirPath: string;
}

export interface SecurityFinding {
  severity: 'high' | 'medium';
  category: string;
  file: string;
  line: number;
  snippet: string;
}

export interface SecurityAuditReport {
  safe: boolean;
  filesScanned: number;
  findings: SecurityFinding[];
  summary: string;
}

export interface InstallSkillResult {
  ok: boolean;
  skill: SkillInfo | null;
  audit: SecurityAuditReport | null;
  output: string;
}

interface AuditRule {
  severity: 'high' | 'medium';
  category: string;
  pattern: RegExp;
}

const AUDIT_RULES: readonly AuditRule[] = [
  {
    severity: 'high',
    category: 'comando distruttivo',
    pattern: /\b(rm\s+-[a-zA-Z]*r[a-zA-Z]*f|rm\s+-[a-zA-Z]*f[a-zA-Z]*r|mkfs\.|dd\s+if=|:\(\)\s*\{)/i,
  },
  {
    severity: 'high',
    category: 'pipe-to-shell',
    pattern: /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(sh|bash|zsh|pwsh|powershell)\b|\biex\s*\(/i,
  },
  {
    severity: 'medium',
    category: 'accesso segreti/env',
    pattern: /(\.env\b|~\/\.ssh\b|id_rsa\b|AWS_SECRET_ACCESS_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|\bprintenv\b)/i,
  },
  {
    severity: 'medium',
    category: 'offuscamento/eval',
    pattern: /(\beval\s*\(|base64\s+(-d|--decode)|Buffer\.from\([^)]*['"]base64['"]\)|new\s+Function\s*\()/i,
  },
];

const MAX_AUDIT_FILE_BYTES = 512 * 1024;

function getSkillsRoot(cwd: string): string {
  return path.join(path.resolve(cwd), '.trikly', 'skills');
}

function sanitizeSkillName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, '')
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function parseSkillMarkdown(
  dirName: string,
  content: string,
): { name: string; description: string; triggers: string[]; instructions: string } {
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!fmMatch) {
    return {
      name: dirName,
      description: content.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim().slice(0, 100) ?? '',
      triggers: [],
      instructions: content.trim(),
    };
  }

  const frontmatter = fmMatch[1] ?? '';
  const body = (fmMatch[2] ?? '').trim();
  let name = dirName;
  let description = '';
  const triggers: string[] = [];

  for (const rawLine of frontmatter.split(/\r?\n/)) {
    const line = rawLine.trim();
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim().replace(/^['"]|['"]$/g, '');
    if (key === 'name' && value) {
      name = value;
    } else if (key === 'description') {
      description = value;
    } else if (key === 'triggers' && value) {
      const cleaned = value.replace(/^\[|\]$/g, '');
      for (const item of cleaned.split(',')) {
        const trimmed = item.trim().replace(/^['"]|['"]$/g, '');
        if (trimmed) triggers.push(trimmed);
      }
    }
  }

  return { name, description, triggers, instructions: body };
}

export async function loadSkill(
  cwd: string,
  name: string,
): Promise<SkillInfo | null> {
  const safeName = sanitizeSkillName(name);
  if (!safeName) return null;
  const dirPath = path.join(getSkillsRoot(cwd), safeName);

  // Try SKILL.md first
  const skillMdPath = path.join(dirPath, 'SKILL.md');
  try {
    const raw = await readFile(skillMdPath, 'utf8');
    const parsed = parseSkillMarkdown(safeName, raw);
    return {
      ...parsed,
      sourceFile: 'SKILL.md',
      dirPath,
    };
  } catch {
    // Fall through to skill.json.
  }

  // Try skill.json
  const skillJsonPath = path.join(dirPath, 'skill.json');
  try {
    const raw = await readFile(skillJsonPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as {
        name?: unknown;
        description?: unknown;
        triggers?: unknown;
        instructions?: unknown;
      };
      return {
        name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : safeName,
        description: typeof obj.description === 'string' ? obj.description : '',
        triggers: Array.isArray(obj.triggers)
          ? obj.triggers.filter((t): t is string => typeof t === 'string')
          : [],
        instructions:
          typeof obj.instructions === 'string' ? obj.instructions.trim() : '',
        sourceFile: 'skill.json',
        dirPath,
      };
    }
  } catch {
    // No valid skill manifest found.
  }

  return null;
}

export async function listSkills(cwd: string): Promise<SkillInfo[]> {
  const root = getSkillsRoot(cwd);
  try {
    const entries = await readdir(root, { withFileTypes: true });
    const skills: SkillInfo[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const loaded = await loadSkill(cwd, entry.name);
      if (loaded) {
        skills.push(loaded);
      }
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

export async function auditSkillDirectory(
  dirPath: string,
): Promise<SecurityAuditReport> {
  const findings: SecurityFinding[] = [];
  let filesScanned = 0;

  async function walk(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      try {
        const info = await stat(fullPath);
        if (info.size > MAX_AUDIT_FILE_BYTES) continue;
        const buf = await readFile(fullPath);
        let isBinary = false;
        const sample = Math.min(buf.length, 2048);
        for (let i = 0; i < sample; i++) {
          if (buf[i] === 0) {
            isBinary = true;
            break;
          }
        }
        if (isBinary) continue;

        filesScanned += 1;
        const relFile = path.relative(dirPath, fullPath).split(path.sep).join('/');
        const lines = buf.toString('utf8').split(/\r?\n/);

        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? '';
          for (const rule of AUDIT_RULES) {
            if (rule.pattern.test(line)) {
              findings.push({
                severity: rule.severity,
                category: rule.category,
                file: relFile,
                line: i + 1,
                snippet: line.trim().slice(0, 120),
              });
            }
          }
        }
      } catch {
        // Ignore unreadable file during audit.
      }
    }
  }

  await walk(dirPath);

  const highCount = findings.filter((f) => f.severity === 'high').length;
  const safe = findings.length === 0;
  const summary = safe
    ? `Audit OK (${filesScanned} file analizzati, nessun pattern sospetto).`
    : `Audit: ${findings.length} avvisi (${highCount} critici) su ${filesScanned} file analizzati.`;

  return {
    safe,
    filesScanned,
    findings,
    summary,
  };
}

export function normalizeGitHubUrl(input: string): { url: string; name: string } | null {
  const trimmed = input.trim();
  const validSegment = (seg: string): boolean =>
    /^[a-zA-Z0-9_.-]+$/.test(seg) && seg !== '.' && seg !== '..';

  if (/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(trimmed)) {
    const parts = trimmed.split('/');
    const owner = parts[0] ?? '';
    const repoRaw = (parts[1] ?? '').replace(/\.git$/i, '');
    if (!validSegment(owner) || !validSegment(repoRaw)) return null;
    const name = sanitizeSkillName(repoRaw);
    if (!name) return null;
    return {
      url: `https://github.com/${owner}/${repoRaw}.git`,
      name,
    };
  }

  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname.toLowerCase() !== 'github.com' ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    const segments = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (segments.length !== 2) return null;
    const owner = segments[0] ?? '';
    const repoRaw = (segments[1] ?? '').replace(/\.git$/i, '');
    if (!validSegment(owner) || !validSegment(repoRaw)) return null;
    const name = sanitizeSkillName(repoRaw);
    if (!name) return null;
    return {
      url: `https://github.com/${owner}/${repoRaw}.git`,
      name,
    };
  } catch {
    return null;
  }
}

export function buildSkillCloneArgs(
  url: string,
  targetDir: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const nullHooksPath = platform === 'win32' ? 'NUL' : '/dev/null';
  return [
    'clone',
    '--depth',
    '1',
    '--config',
    `core.hooksPath=${nullHooksPath}`,
    '--config',
    'core.symlinks=false',
    url,
    targetDir,
  ];
}

export async function installSkillFromGitHub(
  cwd: string,
  repoOrUrl: string,
): Promise<InstallSkillResult> {
  const parsed = normalizeGitHubUrl(repoOrUrl);
  if (!parsed) {
    return {
      ok: false,
      skill: null,
      audit: null,
      output: 'Specifica un repository GitHub valido (`owner/repo` o `https://github.com/owner/repo`).',
    };
  }

  const root = getSkillsRoot(cwd);
  const targetDir = path.join(root, parsed.name);
  await mkdir(root, { recursive: true });
  await rm(targetDir, { recursive: true, force: true });

  try {
    await execFileAsync(
      'git',
      buildSkillCloneArgs(parsed.url, targetDir),
      { timeout: 30_000, windowsHide: true },
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      skill: null,
      audit: null,
      output: `Errore clone skill da GitHub: ${message}`,
    };
  }

  const audit = await auditSkillDirectory(targetDir);
  const skill = await loadSkill(cwd, parsed.name);

  if (!skill) {
    return {
      ok: false,
      skill: null,
      audit,
      output: `Repository clonato in .trikly/skills/${parsed.name}/ ma manca SKILL.md o skill.json.\n${audit.summary}`,
    };
  }

  return {
    ok: true,
    skill,
    audit,
    output: `Skill "${skill.name}" installata in .trikly/skills/${parsed.name}/.\n${audit.summary}`,
  };
}

export async function buildActiveSkillsPrompt(
  cwd: string,
  activeNames: readonly string[],
): Promise<string> {
  if (activeNames.length === 0) return '';

  const chunks: string[] = [];
  for (const name of activeNames) {
    const skill = await loadSkill(cwd, name);
    if (!skill || !skill.instructions) continue;
    chunks.push(
      `[SKILL: ${skill.name}]${skill.description ? `\nDescrizione: ${skill.description}` : ''}\n${skill.instructions}`,
    );
  }

  return chunks.length > 0 ? chunks.join('\n\n') : '';
}
