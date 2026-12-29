/**
 * Cross-platform process helpers.
 *
 * On Windows, npm-installed CLIs (`claude.cmd`, `codex.cmd`, `npm.cmd`, ...) are
 * batch shims. Since Node 18.20.2 / 20.12.2 (CVE-2024-27980) `spawn()` refuses to
 * run `.cmd`/`.bat` files without `shell: true`. Running through cmd.exe means
 * every argument is re-parsed by the shell, so Trikly only allows fixed, safe
 * arguments on that path and never places user prompts in argv there.
 */

const CMD_METACHARS = /["%^&|<>!\r\n]/;

export function isWindowsBatchShim(
  command: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'win32' && /\.(cmd|bat)$/i.test(command);
}

/**
 * Quotes a single argument for cmd.exe. Throws if the argument contains
 * characters that cmd.exe would interpret (quotes, %, ^, &, |, <, >, !, newlines),
 * because those cannot be passed safely through a batch shim.
 */
export function quoteForCmd(arg: string): string {
  if (CMD_METACHARS.test(arg)) {
    throw new Error(
      `Argomento non sicuro per cmd.exe (contiene metacaratteri): ${JSON.stringify(arg.slice(0, 60))}`,
    );
  }
  if (arg.length === 0) return '""';
  return /[\s,;=()]/.test(arg) ? `"${arg}"` : arg;
}

export interface SpawnPlan {
  command: string;
  args: string[];
  shell: boolean;
}

/**
 * Returns how to spawn `command args` safely on the current platform.
 * - POSIX / native executables: direct spawn, no shell.
 * - Windows `.cmd`/`.bat`: shell spawn with every token validated and quoted.
 */
export function planSafeSpawn(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): SpawnPlan {
  if (!isWindowsBatchShim(command, platform)) {
    return { command, args: [...args], shell: false };
  }
  const quotedCommand = quoteForCmd(command);
  const quotedArgs = args.map(quoteForCmd);
  return { command: [quotedCommand, ...quotedArgs].join(' '), args: [], shell: true };
}
