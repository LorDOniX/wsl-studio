import { readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { PackageManager, ProjectScripts } from '@wsls/shared';

const MAX_PACKAGE_JSON = 1024 * 1024;

const exists = (p: string) => stat(p).then(
  () => true,
  () => false,
);

/** Správce balíčků: lockfile → pole "packageManager" → npm. */
export async function detectPackageManager(
  root: string,
  pkg?: Record<string, unknown> | null,
): Promise<{ pm: PackageManager; source: ProjectScripts['packageManagerSource']; hasLockfile: boolean }> {
  const checks: [PackageManager, string[]][] = [
    ['pnpm', ['pnpm-lock.yaml']],
    ['yarn', ['yarn.lock']],
    ['bun', ['bun.lockb', 'bun.lock']],
    ['npm', ['package-lock.json', 'npm-shrinkwrap.json']],
  ];
  for (const [pm, files] of checks) {
    for (const f of files) if (await exists(join(root, f))) return { pm, source: 'lockfile', hasLockfile: true };
  }
  const field = typeof pkg?.packageManager === 'string' ? pkg.packageManager : '';
  const m = /^(npm|pnpm|yarn|bun)@/.exec(field);
  if (m) return { pm: m[1] as PackageManager, source: 'packageManager-field', hasLockfile: false };
  return { pm: 'npm', source: 'default', hasLockfile: false };
}

/** Skripty z package.json kořene projektu (nic se nespouští, jen čte). */
export async function readProjectScripts(root: string): Promise<ProjectScripts> {
  const file = join(root, 'package.json');
  let pkg: Record<string, unknown> | null = null;
  let error: string | null = null;
  let hasPackageJson = false;
  try {
    const st = await stat(file);
    if (!st.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
    hasPackageJson = true;
    if (st.size > MAX_PACKAGE_JSON) throw new Error('package.json je větší než 1 MB.');
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('package.json neobsahuje objekt.');
    pkg = parsed as Record<string, unknown>;
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code !== 'ENOENT') error = `package.json nelze načíst: ${e.message}`;
  }
  const { pm, source } = await detectPackageManager(root, pkg);
  const scripts: ProjectScripts['scripts'] = [];
  const raw = pkg?.scripts;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [name, command] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof command === 'string' && name.length <= 200 && !/[\0\n\r]/.test(name)) scripts.push({ name, command });
    }
  }
  return { hasPackageJson, error, packageManager: pm, packageManagerSource: source, scripts };
}

/** Shell pro `-lic 'exec "$0" "$@"'`: uživatelův, pokud je POSIX-kompatibilní (fish apod. → /bin/bash). */
export function posixShell(shell: string): string {
  return ['bash', 'zsh', 'sh', 'dash', 'ksh'].includes(basename(shell)) ? shell : '/bin/bash';
}

/** argv pro spuštění programu v login shellu uživatele (nvm, PATH) bez interpretace argumentů shellem. */
export function loginShellCommand(shell: string, command: string, args: string[]): string[] {
  return [posixShell(shell), '-lic', 'exec "$0" "$@"', command, ...args];
}

/**
 * argv pro spuštění skriptu v login shellu uživatele (kvůli nvm a PATH), bez interpretace
 * argumentů shellem: `bash -lic 'exec "$0" "$@"' npm run dev -- --port 5174`.
 */
export function runCommand(shell: string, pm: PackageManager, script: string, args: string[]): string[] {
  const sh = posixShell(shell);
  const pmArgs = pm === 'npm' ? ['npm', 'run', script, ...(args.length ? ['--', ...args] : [])] : [pm, 'run', script, ...args];
  return [sh, '-lic', 'exec "$0" "$@"', ...pmArgs];
}

/* ---------------- detekce URL ve výstupu ---------------- */

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/**
 * Najde adresu dev serveru ve výstupu (Vite „➜  Local:   http://localhost:5173/“, Next „- Local: …“,
 * obecně první http://localhost|127.0.0.1|[::1]|0.0.0.0:PORT). Jen nabídka – zdrojem pravdy je konfigurace.
 */
export function detectUrl(text: string): { url: string; port: number } | null {
  const clean = text.replace(ANSI_RE, '');
  const re = /\bhttps?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):(\d{2,5})(\/[^\s'"<>]*)?/gi;
  const all = [...clean.matchAll(re)];
  if (!all.length) return null;
  const local = all.find((m) => /local/i.test(clean.slice(Math.max(0, (m.index ?? 0) - 20), m.index))) ?? all[0]!;
  const port = Number(local[2]);
  if (port < 1 || port > 65535) return null;
  const path = local[3] ?? '/';
  return { url: `http://localhost:${port}${path}`, port };
}
