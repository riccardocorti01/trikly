import path from 'node:path';

const ALLOWED_ENV_TEMPLATES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
]);

const SENSITIVE_BASENAMES = new Set([
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'authorized_keys',
  'known_hosts',
  'credentials',
  'credentials.json',
  'secrets.json',
  '.envrc',
  '.htpasswd',
  '.pgpass',
  '.my.cnf',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.git-credentials',
]);

const SENSITIVE_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.p8',
  '.kdbx',
  '.pkcs12',
  '.der',
]);

export function isSensitiveFilePath(filePath: string): boolean {
  const normalized = filePath.split(path.sep).join('/').toLowerCase();
  const base = path.posix.basename(normalized);

  if (
    normalized === '.git' ||
    normalized.startsWith('.git/') ||
    normalized.includes('/.git/')
  ) {
    return true;
  }

  if (
    normalized === '.ssh' ||
    normalized.startsWith('.ssh/') ||
    normalized.includes('/.ssh/')
  ) {
    return true;
  }

  if (normalized.includes('/.aws/') || normalized.startsWith('.aws/')) {
    return base === 'credentials' || base === 'config';
  }

  if (normalized.includes('/.kube/') || normalized.startsWith('.kube/')) {
    return base === 'config';
  }

  if (normalized.includes('/.docker/') || normalized.startsWith('.docker/')) {
    return base === 'config.json';
  }

  if (
    (base.startsWith('service-account') && base.endsWith('.json')) ||
    base.endsWith('.secret.json') ||
    base.endsWith('.secrets.json')
  ) {
    return true;
  }

  if (base === '.env' || base.startsWith('.env.')) {
    return !ALLOWED_ENV_TEMPLATES.has(base);
  }

  if (SENSITIVE_BASENAMES.has(base)) {
    return true;
  }

  const ext = path.posix.extname(base);
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return true;
  }

  return false;
}

const REDACTION_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // PEM private key blocks
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  // Bearer / Basic authorization headers
  {
    pattern: /\b(Authorization\s*[:=]\s*)(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: '$1$2 [REDACTED]',
  },
  {
    pattern: /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi,
    replacement: '$1 [REDACTED]',
  },
  // Common provider/platform token prefixes
  {
    pattern: /\b(sk-ant-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g,
    replacement: '[REDACTED]',
  },
  // URLs with embedded credentials https://user:pass@host
  {
    pattern: /(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi,
    replacement: '$1$2:[REDACTED]@',
  },
  // KEY / SECRET / TOKEN / PASSWORD assignments (supports quoted JSON/YAML keys)
  {
    pattern: /(['"]?)([A-Z0-9_.-]*(?:API_KEY|SECRET_KEY|ACCESS_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|PRIVATE_KEY|CLIENT_SECRET|PASSWORD|PASSWD|TOKEN|SECRET)[A-Z0-9_.-]*)\1(\s*[=:]\s*)(['"]?)([^\s'",;}\]]{6,})\4/gi,
    replacement: '$1$2$1$3$4[REDACTED]$4',
  },
];

export function redactSecrets(text: string): string {
  if (!text) return text;
  let result = text;
  for (const { pattern, replacement } of REDACTION_PATTERNS) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, replacement);
  }
  return result;
}
