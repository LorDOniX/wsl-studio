import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { log } from './log.js';

/**
 * Vstupní bod backendu.
 *  - produkce (`npm start`): port 4170, servíruje client/dist
 *  - vývoj (`npm run dev`): WSL_STUDIO_DEV=1, port 4171, UI přes Vite na 5173
 */
async function main(): Promise<void> {
  const dev = process.env.WSL_STUDIO_DEV === '1';
  const here = dirname(fileURLToPath(import.meta.url));
  const devVitePort = Number(process.env.WSL_STUDIO_VITE_PORT || 5173);
  const config = await loadConfig({
    dev,
    port: dev ? Number(process.env.WSL_STUDIO_PORT || 4171) : undefined,
    staticDir: dev ? null : resolve(here, '../../client/dist'),
  });
  if (dev) {
    config.publicPorts = [devVitePort, config.port];
    config.publicPort = devVitePort;
  } else {
    config.publicPorts = [config.port];
    config.publicPort = config.port;
  }

  const app = await createApp(config);
  try {
    await app.listen();
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'EADDRINUSE') {
      log.error('server', `Port ${config.port} je obsazený. Neběží už jiná instance WSL Studio? (ss -ltnp | grep ${config.port})`);
    } else log.error('server', `Start selhal: ${e.message}`);
    process.exit(1);
  }

  const health = await app.ctx.health.get(true);
  log.info('server', `Backend naslouchá na http://${config.host}:${config.port} (${dev ? 'vývojový režim' : 'produkce'})`);
  log.info('server', `Konfigurace: ${config.configPath}`);
  if (!health.tools.nodePty.available) log.error('server', health.tools.nodePty.error ?? 'node-pty nedostupný');
  if (!health.tools.tmux.available) log.error('server', 'tmux není nainstalován: sudo apt install tmux');
  if (!health.tools.rg.available) log.warn('server', 'ripgrep (rg) není nainstalován – hledání bude omezené: sudo apt install ripgrep');
  if (!dev && !existsSync(join(config.staticDir ?? '', 'index.html'))) log.warn('server', 'Chybí build UI – spusť npm run build.');

  const url = await app.issueLoginUrl();
  console.log('\n  Otevři WSL Studio v prohlížeči (odkaz platí 10 minut, jednorázově):\n');
  console.log(`    ${url}\n`);
  console.log('  Nový odkaz kdykoli vygeneruje: npm run token\n');

  let closing = false;
  const shutdown = async (sig: string) => {
    if (closing) return;
    closing = true;
    log.info('server', `${sig} – ukončuji backend (tmux relace běží dál).`);
    const force = setTimeout(() => process.exit(0), 3000);
    force.unref();
    await app.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  log.error('server', (err as Error).message);
  process.exit(1);
});
