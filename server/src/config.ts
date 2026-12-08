import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { AgentInterruptKey, AgentProfileId } from '@wsls/shared';
import { readJson, writeJsonAtomic } from './state-store.js';
import { log } from './log.js';

export const CONFIG_SCHEMA_VERSION = 1;

export const DEFAULT_HIDE = ['.git', '.DS_Store', 'Thumbs.db'];
export const DEFAULT_EXCLUDE = [
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.cache',
  '.next',
  '.nuxt',
  '.turbo',
  '.vite',
  '.parcel-cache',
  '__pycache__',
  '.venv',
];

/** Výchozí profily: Esc přeruší práci agenta (Ctrl+C by oba CLI ukončil). */
export const DEFAULT_AGENT_PROFILES = [
  { id: 'claude', label: 'Claude Code', command: 'claude', args: [], versionArgs: ['--version'], interruptKeys: ['Escape'] },
  { id: 'codex', label: 'Codex', command: 'codex', args: [], versionArgs: ['--version'], interruptKeys: ['Escape'] },
];

export const ConfigFileSchema = z.object({
  schemaVersion: z.literal(CONFIG_SCHEMA_VERSION),
  /** Povolené kořeny projektů (lze použít ~). Aplikace nic mimo ně neregistruje. */
  projectRoots: z.array(z.string().min(1)).max(50),
  /** Port produkčního serveru. */
  port: z.number().int().min(1024).max(65535).default(4170),
  /** Shell pro nové terminály. Prázdné = $SHELL nebo /bin/bash. */
  shell: z.string().default(''),
  files: z
    .object({
      /** Max. velikost textového souboru otevíraného v editoru (bajty). */
      maxTextBytes: z
        .number()
        .int()
        .min(1024)
        .max(50 * 1024 * 1024)
        .default(5 * 1024 * 1024),
      /** Vzory skryté v Exploreru i hledání (název nebo relativní glob). */
      hide: z.array(z.string().min(1).max(200)).max(200).default(DEFAULT_HIDE),
      /** Vzory zobrazené šedě, nesledované watcherem a vynechané z hledání. */
      exclude: z.array(z.string().min(1).max(200)).max(200).default(DEFAULT_EXCLUDE),
    })
    .default({ maxTextBytes: 5 * 1024 * 1024, hide: DEFAULT_HIDE, exclude: DEFAULT_EXCLUDE }),
  /**
   * Profily AI agentů (CLI). Jen odsud – API ani UI je nemůže vytvořit ani změnit (žádný skrytý obecný exec).
   * Spouští se v login shellu: `$SHELL -lic 'exec "$0" "$@"' <command> <args…>`.
   */
  agentProfiles: z
    .array(
      z.object({
        id: AgentProfileId,
        label: z.string().trim().min(1).max(40),
        command: z
          .string()
          .min(1)
          .max(500)
          .refine((c) => !/[\u0000-\u001f]/.test(c) && !c.startsWith('-'), 'Neplatný příkaz.'),
        args: z
          .array(
            z
              .string()
              .max(1000)
              .refine((a) => !a.includes('\0')),
          )
          .max(50)
          .default([]),
        versionArgs: z.array(z.string().max(100)).max(5).default(['--version']),
        interruptKeys: z.array(AgentInterruptKey).min(1).max(5).default(['Escape']),
      }),
    )
    .max(20)
    .refine((l) => new Set(l.map((p) => p.id)).size === l.length, 'Duplicitní id profilu agenta.')
    .default(DEFAULT_AGENT_PROFILES),
  /** Panel Docker: příkaz docker CLI (hledá se v PATH backendu). */
  docker: z
    .object({
      command: z
        .string()
        .min(1)
        .max(500)
        .refine((c) => !/[\u0000-\u001f]/.test(c) && !c.startsWith('-'), 'Neplatný příkaz.')
        .default('docker'),
    })
    .default({ command: 'docker' }),
  limits: z
    .object({
      maxSessionsPerProject: z.number().int().min(1).max(100).default(20),
      maxSessionsTotal: z.number().int().min(1).max(500).default(60),
      maxClientsPerSession: z.number().int().min(1).max(16).default(4),
    })
    .default({ maxSessionsPerProject: 20, maxSessionsTotal: 60, maxClientsPerSession: 4 }),
});
export type ConfigFile = z.infer<typeof ConfigFileSchema>;

export interface RuntimeConfig {
  file: ConfigFile;
  configDir: string;
  stateDir: string;
  configPath: string;
  /** Kanonicky rozbalené kořeny (bez ~), v pořadí z konfigurace. */
  projectRoots: string[];
  /** Adresa, na které backend naslouchá. Vždy loopback. */
  host: '127.0.0.1';
  port: number;
  /** Porty, přes které může prohlížeč IDE oslovit (prod port, v dev i port Vite). */
  publicPorts: number[];
  /** Port, který se uživateli ukáže v přihlašovací URL. */
  publicPort: number;
  shell: string;
  tmuxSocket: string;
  staticDir: string | null;
  dev: boolean;
}

export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

function defaultConfig(): ConfigFile {
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    projectRoots: ['~/projekty', '~/projects'],
    port: 4170,
    shell: '',
    files: { maxTextBytes: 5 * 1024 * 1024, hide: DEFAULT_HIDE, exclude: DEFAULT_EXCLUDE },
    agentProfiles: DEFAULT_AGENT_PROFILES,
    limits: { maxSessionsPerProject: 20, maxSessionsTotal: 60, maxClientsPerSession: 4 },
    docker: { command: 'docker' },
  };
}

function envPort(name: string): number | undefined {
  const v = process.env[name];
  if (!v) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) {
    throw new Error(`Proměnná ${name} musí být port 1024–65535.`);
  }
  return n;
}

export interface LoadConfigOptions {
  /** Přepíše port (testy, dev). */
  port?: number;
  dev?: boolean;
  staticDir?: string | null;
  configDir?: string;
  stateDir?: string;
  tmuxSocket?: string;
  publicPorts?: number[];
  publicPort?: number;
}

export async function loadConfig(opts: LoadConfigOptions = {}): Promise<RuntimeConfig> {
  const configDir = opts.configDir ?? (process.env.WSL_STUDIO_CONFIG_DIR || join(homedir(), '.config', 'wsl-studio'));
  const stateDir = opts.stateDir ?? (process.env.WSL_STUDIO_STATE_DIR || join(homedir(), '.local', 'state', 'wsl-studio'));
  const configPath = join(configDir, 'config.json');

  let created = false;
  const file = await readJson(configPath, ConfigFileSchema, () => {
    created = true;
    return defaultConfig();
  });
  if (created) {
    await writeJsonAtomic(configPath, file);
    log.info('config', `Vytvořena výchozí konfigurace ${configPath}`);
  }

  const port = opts.port ?? envPort('WSL_STUDIO_PORT') ?? file.port;
  const dev = opts.dev ?? false;
  const publicPorts = opts.publicPorts ?? [port];
  const publicPort = opts.publicPort ?? publicPorts[0] ?? port;
  const shell = file.shell || process.env.SHELL || '/bin/bash';
  if (!shell.startsWith('/')) throw new Error('Konfigurace "shell" musí být absolutní cesta.');

  return {
    file,
    configDir,
    stateDir,
    configPath,
    projectRoots: file.projectRoots.map((r) => resolve(expandHome(r))),
    host: '127.0.0.1',
    port,
    publicPorts,
    publicPort,
    shell,
    tmuxSocket: opts.tmuxSocket ?? (process.env.WSL_STUDIO_TMUX_SOCKET || 'wsl-studio'),
    staticDir: opts.staticDir ?? null,
    dev,
  };
}
