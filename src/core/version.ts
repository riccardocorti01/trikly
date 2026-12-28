import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FALLBACK_VERSION = '1.0.0';

function readPackageVersion(): string {
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(currentDir, '..', '..', 'package.json');
    const raw = readFileSync(pkgPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      'version' in parsed &&
      typeof (parsed as { version?: unknown }).version === 'string'
    ) {
      const version = (parsed as { version: string }).version.trim();
      if (version.length > 0) {
        return version;
      }
    }
  } catch {
    // Fall back to bundled version if package.json cannot be read.
  }
  return FALLBACK_VERSION;
}

export const VERSION: string = readPackageVersion();
