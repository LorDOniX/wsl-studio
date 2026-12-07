#!/usr/bin/env node
/**
 * `npm run sessions` – výpis tmux relací WSL Studio.
 * `npm run sessions -- --kill-all` – ukončí všechny relace (po potvrzení), tj. i procesy v nich.
 */
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';

const socket = process.env.WSL_STUDIO_TMUX_SOCKET || 'wsl-studio';
const fmt = '#{session_name}\t#{@wsls_project}\t#{@wsls_kind}\t#{session_attached}\t#{t:session_created}';

let out = '';
try {
  out = execFileSync('tmux', ['-L', socket, 'list-sessions', '-F', fmt], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
} catch (err) {
  if (err.code === 'ENOENT') {
    console.error('tmux není nainstalován.');
    process.exit(1);
  }
  console.log('Žádné relace WSL Studio (tmux server neběží).');
  process.exit(0);
}
const rows = out.trim().split('\n').filter(Boolean).map((l) => l.split('\t'));
console.log(`Relace WSL Studio (tmux -L ${socket}):\n`);
console.log('NÁZEV\t\t\tPROJEKT\t\tDRUH\tKLIENTI\tVYTVOŘENO');
for (const r of rows) console.log(r.join('\t'));

if (process.argv.includes('--kill-all')) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`\nUkončit všech ${rows.length} relací včetně procesů v nich? Napiš "ano": `);
  rl.close();
  if (answer.trim().toLowerCase() === 'ano') {
    execFileSync('tmux', ['-L', socket, 'kill-server']);
    console.log('Relace ukončeny.');
  } else console.log('Zrušeno.');
}
