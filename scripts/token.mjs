#!/usr/bin/env node
/**
 * `npm run token` – vygeneruje nový jednorázový přihlašovací odkaz (platí 10 minut).
 * Běžící server si token přečte ze stavového adresáře; restart není potřeba.
 * Volba --dev vytvoří odkaz pro vývojový režim (Vite na 5173).
 */
import { randomBytes, createHash } from 'node:crypto';
import { readFile, writeFile, rename, mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const dev = process.argv.includes('--dev');
const configDir = process.env.WSL_STUDIO_CONFIG_DIR || join(homedir(), '.config', 'wsl-studio');
const stateDir = process.env.WSL_STUDIO_STATE_DIR || join(homedir(), '.local', 'state', 'wsl-studio');

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

async function writeAtomic(file, content) {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  const fh = await open(tmp, 'w', 0o600);
  await fh.writeFile(content);
  await fh.sync();
  await fh.close();
  await rename(tmp, file);
}

const config = await readJson(join(configDir, 'config.json'), {});
const port = dev
  ? Number(process.env.WSL_STUDIO_VITE_PORT || 5173)
  : Number(process.env.WSL_STUDIO_PORT || config.port || 4170);

const file = join(stateDir, 'bootstrap.json');
const data = await readJson(file, { schemaVersion: 1, tokens: [] });
const now = Date.now();
const token = randomBytes(32).toString('base64url');
const tokens = (Array.isArray(data.tokens) ? data.tokens : []).filter((t) => t.expiresAt > now).slice(-4);
tokens.push({ hash: createHash('sha256').update(token).digest('base64url'), expiresAt: now + 10 * 60 * 1000 });
await writeAtomic(file, JSON.stringify({ schemaVersion: 1, tokens }, null, 2) + '\n');
const url = `http://localhost:${port}/#token=${token}`;
await writeFile(join(stateDir, 'bootstrap-url'), url + '\n', { mode: 0o600 });

console.log('\n  Přihlašovací odkaz WSL Studio (platí 10 minut, jednorázově):\n');
console.log(`    ${url}\n`);
