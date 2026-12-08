import { createReadStream } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ContentReplaceRequest,
  ContentSearchQuery,
  CreateEntryRequest,
  DeleteEntryRequest,
  RenameEntryRequest,
  WriteFileRequest,
  type ProjectMeta,
} from '@wsls/shared';
import type { AppContext } from '../app.js';
import { FileService } from '../services/file-service.js';
import { searchContent } from '../services/search-service.js';
import { replaceContent } from '../services/replace-service.js';
import { collectTypings } from '../services/typings-service.js';
import { log } from '../log.js';

const IdParams = z.object({ id: z.string().regex(/^[a-z0-9]{6,32}$/) });
const PathQuery = z.object({ path: z.string().max(4096).default('') });
const SearchQuery = z.object({ q: z.string().trim().min(1).max(200) });

async function pkgVersion(root: string, name: string): Promise<string | null> {
  try {
    const raw = await readFile(join(root, 'node_modules', name, 'package.json'), 'utf8');
    const v = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof v === 'string' && v.length < 40 ? v : null;
  } catch {
    return null;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export function registerFileRoutes(app: FastifyInstance, ctx: AppContext): void {
  const files = async (projectId: string) => {
    const root = await ctx.projects.resolveRoot(projectId);
    return new FileService(root, ctx.ignore, ctx.config.file.files.maxTextBytes);
  };

  app.get('/api/projects/:id/tree', async (req) => {
    const { id } = IdParams.parse(req.params);
    const { path } = PathQuery.parse(req.query);
    return (await files(id)).listDir(path);
  });

  app.get('/api/projects/:id/file', async (req) => {
    const { id } = IdParams.parse(req.params);
    const { path } = PathQuery.parse(req.query);
    return (await files(id)).readFile(path);
  });

  app.put('/api/projects/:id/file', { bodyLimit: 64 * 1024 * 1024 }, async (req) => {
    const { id } = IdParams.parse(req.params);
    const body = WriteFileRequest.parse(req.body);
    const svc = await files(id);
    const res = await svc.writeFile(body.path, body.content, body.expectedRevision, body.bom ?? false);
    ctx.search.invalidate(svc.root);
    return res;
  });

  app.get('/api/projects/:id/entries/info', async (req) => {
    const { id } = IdParams.parse(req.params);
    const { path } = PathQuery.parse(req.query);
    return (await files(id)).entryInfo(path);
  });

  app.post('/api/projects/:id/entries', async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    const body = CreateEntryRequest.parse(req.body);
    const svc = await files(id);
    const res = await svc.createEntry(body.path, body.kind);
    ctx.search.invalidate(svc.root);
    return reply.status(201).send(res);
  });

  app.patch('/api/projects/:id/entries', async (req) => {
    const { id } = IdParams.parse(req.params);
    const body = RenameEntryRequest.parse(req.body);
    const svc = await files(id);
    const res = await svc.renameEntry(body.from, body.to);
    ctx.search.invalidate(svc.root);
    return res;
  });

  /** Trvalé smazání – vyžaduje { confirm: true } (potvrzovací dialog v UI). */
  app.delete('/api/projects/:id/entries', async (req) => {
    const { id } = IdParams.parse(req.params);
    const body = DeleteEntryRequest.parse(req.body);
    const svc = await files(id);
    const res = await svc.deleteEntry(body.path);
    ctx.search.invalidate(svc.root);
    log.info('files', `Smazáno: ${res.path} (projekt ${id})`);
    return res;
  });

  /**
   * Obrázky pro prohlížeč souborů. Ostatní typy se posílají jako příloha a vše
   * s CSP sandbox + nosniff → případné skripty (např. v SVG) nikdy neběží v originu IDE.
   */
  app.get('/api/projects/:id/raw', async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    const { path } = PathQuery.parse(req.query);
    const { real, mime, size } = await (await files(id)).resolveRaw(path);
    reply.header('content-security-policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
    reply.header('x-content-type-options', 'nosniff');
    reply.header('content-length', String(size));
    if (mime) reply.type(mime);
    else {
      reply.type('application/octet-stream');
      reply.header('content-disposition', 'attachment');
    }
    return reply.send(createReadStream(real));
  });

  app.get('/api/projects/:id/search/files', async (req) => {
    const { id } = IdParams.parse(req.params);
    const { q } = SearchQuery.parse(req.query);
    const root = await ctx.projects.resolveRoot(id);
    return ctx.search.searchFiles(root, q);
  });

  /**
   * Hledání v obsahu přes `rg --json`. Zrušení požadavku (nový dotaz v UI) ukončí rg.
   * Limity: 1000 shod, 50 na soubor, soubory do 2 MB, 10 s.
   */
  app.get('/api/projects/:id/search/content', async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    const query = ContentSearchQuery.parse(req.query);
    const root = await ctx.projects.resolveRoot(id);
    const ac = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableFinished) ac.abort();
    };
    reply.raw.once('close', onClose);
    try {
      return await searchContent(root, query, { rgExcludeGlobs: ctx.ignore.rgExcludeGlobs(), signal: ac.signal });
    } finally {
      reply.raw.off('close', onClose);
    }
  });

  /** Nahrazení v souborech z výsledku hledání (potvrzené v UI). Výsledek po souborech + záznam do Výstupu. */
  app.post('/api/projects/:id/search/replace', async (req) => {
    const { id } = IdParams.parse(req.params);
    const body = ContentReplaceRequest.parse(req.body);
    const res = await replaceContent(await files(id), body);
    const skipped = res.results.filter((r) => r.status !== 'replaced');
    const what = `„${body.q}“ → „${body.replacement}“${body.regex ? ' (regex)' : ''}`;
    ctx.output.add(
      id,
      skipped.length ? 'warn' : 'info',
      'replace',
      `Nahrazeno ${what}: ${res.replacedMatches} shod v ${res.replacedFiles} souborech` +
        (skipped.length ? `; přeskočeno ${skipped.length}:\n${skipped.map((r) => `  ${r.path}: ${r.reason ?? r.status}`).join('\n')}` : '.'),
    );
    log.info('files', `Nahrazení v projektu ${id}: ${res.replacedMatches} shod, ${res.replacedFiles} souborů, přeskočeno ${skipped.length}`);
    return res;
  });

  /** Deklarace z node_modules a volby z tsconfigu pro IntelliSense Monaca (jen čtení, s limity). */
  app.get('/api/projects/:id/typings', async (req) => {
    const { id } = IdParams.parse(req.params);
    const root = await ctx.projects.resolveRoot(id);
    return collectTypings(root, ctx.config.projectRoots);
  });

  /** Metadata projektu pro stavovou lištu – jen skutečně zjištěné hodnoty. */
  app.get('/api/projects/:id/meta', async (req): Promise<ProjectMeta> => {
    const { id } = IdParams.parse(req.params);
    const root = await ctx.projects.resolveRoot(id);
    const [typescript, vite, pnpm, yarn, bun, npm] = await Promise.all([
      pkgVersion(root, 'typescript'),
      pkgVersion(root, 'vite'),
      exists(join(root, 'pnpm-lock.yaml')),
      exists(join(root, 'yarn.lock')),
      exists(join(root, 'bun.lock')).then(async (b) => b || exists(join(root, 'bun.lockb'))),
      exists(join(root, 'package-lock.json')),
    ]);
    const packageManager = pnpm ? 'pnpm' : yarn ? 'yarn' : bun ? 'bun' : npm ? 'npm' : null;
    return { typescript, vite, packageManager, watcher: ctx.watcher.statusOf(id) };
  });
}
