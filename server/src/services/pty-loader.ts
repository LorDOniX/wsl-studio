import type * as NodePty from 'node-pty';

/**
 * Líné načtení nativního modulu node-pty. Při chybě buildu backend běží dál
 * a health/terminál chybu srozumitelně hlásí.
 */
export type PtyModule = Pick<typeof NodePty, 'spawn'>;
export type IPty = NodePty.IPty;

let mod: PtyModule | null = null;
let loadError: string | null = null;
let version: string | null = null;

export async function loadPty(): Promise<void> {
  try {
    const m = (await import('node-pty')) as unknown as PtyModule & { default?: PtyModule };
    mod = typeof m.spawn === 'function' ? m : (m.default ?? null);
    if (!mod) throw new Error('modul neexportuje spawn()');
    try {
      const { createRequire } = await import('node:module');
      const req = createRequire(import.meta.url);
      version = (req('node-pty/package.json') as { version: string }).version;
    } catch {
      version = null;
    }
  } catch (err) {
    mod = null;
    loadError =
      `node-pty nelze načíst (${(err as Error).message}). Ověř, že používáš Linuxový Node z nvm ` +
      `(\`which node\`), nainstaluj build-essential a python3 a spusť \`npm rebuild node-pty\`.`;
  }
}

export function getPty(): PtyModule | null {
  return mod;
}

export function ptyStatus(): { available: boolean; version: string | null; error?: string } {
  return mod ? { available: true, version } : { available: false, version: null, error: loadError ?? 'nenačteno' };
}
