import { readFileSync } from 'node:fs';

function readPackageVersion(): string {
  try {
    const pkgUrl = new URL('../../package.json', import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgUrl, 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim().length > 0
      ? parsed.version.trim()
      : '1.1.0';
  } catch {
    return '1.1.0';
  }
}

export const APP_VERSION: string = readPackageVersion();
export const VERSION: string = APP_VERSION;
