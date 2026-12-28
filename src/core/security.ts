import { realpathSync } from 'node:fs';
import { lstat, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';

/**
 * Environment variable names and patterns that hold credentials/secrets and
 * should not be inherited by arbitrary agent-executed shell commands or hooks
 * unless the user explicitly sets TRIKLY_INHERIT_SECRETS=1.
 */
const SENSITIVE_ENV_EXACT = new Set([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AZURE_OPENAI_API_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'HF_TOKEN',
  'HUGGINGFACE_HUB_TOKEN',
  'SLACK_TOKEN',
  'DISCORD_TOKEN',
  'STRIPE_SECRET_KEY',
  'DATABASE_URL',
]);

const SENSITIVE_ENV_PATTERN =
  /(^|_)(API_KEY|SECRET|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|CREDENTIALS|TOKEN)$/i;

const SAFE_ENV_ALLOWLIST = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'COLORTERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'PWD',
  'TMPDIR',
  'TMP',
  'TEMP',
  'EDITOR',
  'VISUAL',
  'CI',
  'NO_COLOR',
  'FORCE_COLOR',
  'NODE_ENV',
  'NODE_OPTIONS',
]);

/**
 * Returns a copy of `env` with sensitive credential environment variables
 * stripped for untrusted child processes (`run_command`, hooks).
 * Set `TRIKLY_INHERIT_SECRETS=1` to opt out when a local build/test command
 * legitimately requires secret environment variables.
 */
export function sanitizeChildEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (env.TRIKLY_INHERIT_SECRETS === '1' || env.TRIKLY_INHERIT_SECRETS === 'true') {
    return { ...env };
  }

  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upperKey = key.toUpperCase();
    if (SAFE_ENV_ALLOWLIST.has(key) || SAFE_ENV_ALLOWLIST.has(upperKey)) {
      sanitized[key] = value;
      continue;
    }
    if (
      SENSITIVE_ENV_EXACT.has(key) ||
      SENSITIVE_ENV_EXACT.has(upperKey) ||
      SENSITIVE_ENV_PATTERN.test(key)
    ) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

const SECRET_REDACTION_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  replacement: string;
}> = [
  // PEM private key blocks
  {
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  // OpenAI / Anthropic / Stripe style sk-* keys
  {
    pattern: /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  // GitHub tokens
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replacement: '[REDACTED_GITHUB_TOKEN]',
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replacement: '[REDACTED_GITHUB_TOKEN]',
  },
  // Google API keys
  {
    pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replacement: '[REDACTED_GOOGLE_KEY]',
  },
  // AWS access key IDs
  {
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED_AWS_KEY]',
  },
  // Bearer tokens in headers/logs
  {
    pattern: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
    replacement: '$1[REDACTED_TOKEN]',
  },
  // Generic KEY="VALUE" / KEY='VALUE' quoted secret assignments
  {
    pattern:
      /(\b[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD)\s*=\s*)(['"])([^'"\r\n]+)\2/gi,
    replacement: '$1$2[REDACTED]$2',
  },
  // Generic KEY=VALUE unquoted secret assignments
  {
    pattern:
      /(\b[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD)\s*=\s*)([^\s'"`;]+)/gi,
    replacement: '$1[REDACTED]',
  },
  // JSON string fields containing sensitive keys (e.g. "api_key": "...", "accessToken": "...")
  {
    pattern:
      /("(?:[^"]*(?:api[_-]?key|secret|token|password|passwd|private[_-]?key|credential)[^"]*)"\s*:\s*")([^"\r\n]+)(")/gi,
    replacement: '$1[REDACTED]$3',
  },
];

/**
 * Redacts common API keys, tokens, and private keys before writing debug logs
 * or error summaries.
 */
export function redactSecrets(text: string): string {
  let result = text;
  for (const { pattern, replacement } of SECRET_REDACTION_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

/**
 * Returns true if `target` is equal to or nested inside `root` (both resolved).
 */
export function isPathInsideRoot(root: string, target: string): boolean {
  const normalizedRoot = path.resolve(root);
  const normalizedTarget = path.resolve(target);
  const relative = path.relative(normalizedRoot, normalizedTarget);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/**
 * Lexical path containment check (no filesystem access).
 * Rejects `..` traversal while still allowing legitimate filenames like `..foo`.
 */
export function resolveSafePathLexical(cwd: string, targetPath: string): string {
  const root = path.resolve(cwd);
  const resolved = path.resolve(root, targetPath);
  if (!isPathInsideRoot(root, resolved)) {
    throw new Error(
      `Path outside working directory is not allowed: ${targetPath}`,
    );
  }
  return resolved;
}

/**
 * Converts a canonical or resolved path inside `cwd` into a POSIX relative path,
 * resolving `cwd` via `realpathSync` when possible so symlinked workspaces
 * (e.g. macOS `/var` -> `/private/var`) produce clean relative paths.
 */
export function toCanonicalRelativePosix(cwd: string, absPath: string): string {
  const resolvedRoot = path.resolve(cwd);
  let canonicalRoot = resolvedRoot;
  try {
    canonicalRoot = realpathSync(resolvedRoot);
  } catch {
    canonicalRoot = resolvedRoot;
  }
  const rel = path.relative(canonicalRoot, absPath);
  return (rel || '.').split(path.sep).join('/');
}

const MAX_SYMLINK_HOPS = 40;

/**
 * Resolves `targetPath` relative to `cwd`, verifies via `realpath` / hop-by-hop
 * symlink resolution that neither the target nor any symlink chain (including
 * multi-hop dangling symlinks) or parent component escapes `cwd`, and returns
 * the **canonical** resolved path (so internal symlinks such as
 * `safe.txt -> .env` resolve to `<cwd>/.env` for sensitive-path checks).
 * Rejects symlink loops and ambiguous/unresolvable paths.
 */
export async function resolveSafeRealPath(
  cwd: string,
  targetPath: string,
): Promise<string> {
  const lexical = resolveSafePathLexical(cwd, targetPath);
  const resolvedRoot = path.resolve(cwd);

  let realRoot: string;
  try {
    realRoot = await realpath(resolvedRoot);
  } catch {
    realRoot = resolvedRoot;
  }

  let current = lexical;
  for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop++) {
    let info;
    try {
      info = await lstat(current);
    } catch (err: unknown) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (code !== 'ENOENT') {
        throw new Error(
          `Unable to safely resolve path: ${targetPath}`,
        );
      }

      // Target does not exist (either a new file or the final target of a
      // dangling symlink). Verify the nearest existing ancestor stays inside realRoot.
      let probe = path.dirname(current);
      while (true) {
        try {
          const realAncestor = await realpath(probe);
          if (!isPathInsideRoot(realRoot, realAncestor)) {
            throw new Error(
              `Parent path escapes working directory via symlink: ${targetPath}`,
            );
          }
          const candidate = path.join(realAncestor, path.relative(probe, current));
          if (!isPathInsideRoot(realRoot, candidate)) {
            throw new Error(
              `Resolved path escapes working directory: ${targetPath}`,
            );
          }
          return candidate;
        } catch (ancestorErr: unknown) {
          if (
            ancestorErr instanceof Error &&
            ancestorErr.message.includes('escapes working directory')
          ) {
            throw ancestorErr;
          }
          const parent = path.dirname(probe);
          if (parent === probe) {
            throw new Error(
              `Unable to verify ancestor containment for path: ${targetPath}`,
            );
          }
          probe = parent;
        }
      }
    }

    if (info.isSymbolicLink()) {
      if (hop === MAX_SYMLINK_HOPS) {
        throw new Error(
          `Symlink loop or excessive symlink depth detected: ${targetPath}`,
        );
      }

      // Resolve parent directory canonically before following the symlink
      let realParent: string;
      try {
        realParent = await realpath(path.dirname(current));
      } catch {
        throw new Error(
          `Unable to resolve symlink parent directory: ${targetPath}`,
        );
      }
      if (!isPathInsideRoot(realRoot, realParent)) {
        throw new Error(
          `Symlink parent escapes working directory: ${targetPath}`,
        );
      }

      const rawLinkTarget = await readlink(current);
      const nextTarget = path.resolve(realParent, rawLinkTarget);
      if (!isPathInsideRoot(realRoot, nextTarget)) {
        throw new Error(
          `Symlink target escapes working directory: ${targetPath}`,
        );
      }
      current = nextTarget;
      continue;
    }

    // Existing non-symlink entry: verify its full canonical realpath
    const realTarget = await realpath(current);
    if (!isPathInsideRoot(realRoot, realTarget)) {
      throw new Error(
        `Resolved path escapes working directory: ${targetPath}`,
      );
    }
    return realTarget;
  }

  throw new Error(
    `Symlink loop or excessive symlink depth detected: ${targetPath}`,
  );
}
