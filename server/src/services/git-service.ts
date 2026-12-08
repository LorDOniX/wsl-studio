import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { lstat, open, readlink } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { watch, type FSWatcher } from 'chokidar';
import type {
  GitBranches,
  GitChange,
  GitDiff,
  GitDiffMode,
  GitFileStatus,
  GitOperation,
  GitOpResult,
  GitResetPreview,
  GitStash,
  GitStatus,
  GitStatusResponse,
} from '@wsls/shared';
import { ApiError } from '../errors.js';
import { log } from '../log.js';
import type { ProjectService } from './project-service.js';
import type { OutputLog } from './output-log.js';
import { PathGuard } from './path-guard.js';
import type { Trash } from './trash.js';
import { fsTypeOf } from './watcher-service.js';
import { gitError, gitMessage, gitOutput, parseStatusV2, runGit, type GitRunOptions } from './git.js';

const MAX_LIST = 5000;
const STATUS_MAX_BYTES = 8 * 1024 * 1024;
const DIFF_MAX_BYTES = 2 * 1024 * 1024;
const COMMIT_TIMEOUT_MS = 5 * 60_000; // hooky (lint, testy)
const WATCH_DEBOUNCE_MS = 300;
const IDLE_CLOSE_MS = 30_000;

export interface RepoInfo {
  /** kořen pracovního stromu */
  top: string;
  /** cesta projektu v repozitáři ('' nebo 'sub/dir/') */
  prefix: string;
  gitDir: string;
  commonDir: string;
  /** kanonický kořen projektu */
  root: string;
}

interface RepoWatch {
  refs: number;
  key: string | null;
  watcher: FSWatcher | null;
  timer: NodeJS.Timeout | null;
  closeTimer: NodeJS.Timeout | null;
  starting: Promise<void> | null;
}

/**
 * Git panel: tenký wrapper nad git CLI (spawn, pole argumentů, cesty za `--` / přes stdin s NUL).
 * Projekt může být podadresář repozitáře – cesty se mapují přes `--show-prefix`.
 * Mutační operace jsou serializované per repozitář. Nic se necommituje ani nepushuje samo.
 *
 * Události: 'changed' (projectId) – změna indexu/HEAD/refs nebo dokončená operace.
 */
export class GitService extends EventEmitter {
  private queues = new Map<string, Promise<unknown>>();
  private watches = new Map<string, RepoWatch>();

  constructor(
    private readonly projects: ProjectService,
    private readonly output: OutputLog,
    private readonly trash: Trash,
  ) {
    super();
  }

  /* ---------------- repozitář ---------------- */

  async repoOf(projectId: string): Promise<RepoInfo | { isRepo: false; reason: string | null }> {
    const root = await this.projects.resolveRoot(projectId);
    const r = await runGit(['rev-parse', '--show-toplevel', '--show-prefix', '--absolute-git-dir', '--git-common-dir'], {
      cwd: root,
      readOnly: true,
    });
    if (r.code !== 0) {
      const msg = gitMessage(r);
      if (/dubious ownership/.test(msg)) {
        return { isRepo: false, reason: 'Git odmítá repozitář jiného vlastníka (safe.directory). Viz výpis `git status` v terminálu.' };
      }
      if (/not a git repository/i.test(msg)) return { isRepo: false, reason: null };
      if (/this operation must be run in a work tree/.test(msg)) return { isRepo: false, reason: 'Projekt leží uvnitř adresáře .git.' };
      return { isRepo: false, reason: msg || null };
    }
    const [top = '', prefix = '', gitDir = '', common = ''] = r.stdout.toString('utf8').split('\n');
    return { top, prefix, gitDir, commonDir: isAbsolute(common) ? common : resolve(root, common), root };
  }

  private async requireRepo(projectId: string): Promise<RepoInfo> {
    const repo = await this.repoOf(projectId);
    if ('isRepo' in repo) throw new ApiError(404, 'NOT_A_GIT_REPO', repo.reason ?? 'Projekt není Git repozitář.');
    return repo;
  }

  /** Cesta relativní k projektu → cesta v repozitáři. Odmítá `..`, absolutní cesty a `.git`. */
  private repoPath(repo: RepoInfo, input: string): string {
    const guard = new PathGuard(repo.root);
    const rel = guard.normalize(input);
    if (!rel) throw new ApiError(400, 'PATH_INVALID', 'Cesta nesmí být kořen projektu.');
    if (guard.isGitInternal(rel)) throw new ApiError(403, 'READ_ONLY_PATH', 'Interní data Gitu (.git) nejsou součástí změn.');
    return repo.prefix + rel;
  }

  private toProject(repo: RepoInfo, repoPath: string | null): string | null {
    if (repoPath === null) return null;
    if (!repo.prefix) return repoPath;
    return repoPath.startsWith(repo.prefix) ? repoPath.slice(repo.prefix.length) : null;
  }

  private git(repo: RepoInfo, args: string[], o: Omit<GitRunOptions, 'cwd'> = {}) {
    return runGit(args, { cwd: repo.top, ...o });
  }

  /** Serializace mutací per repozitář (worktree sdílí common dir, ale má vlastní index – klíč je gitDir). */
  private enqueue<T>(repo: RepoInfo, fn: () => Promise<T>): Promise<T> {
    const key = repo.gitDir;
    const prev = this.queues.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tail = next.catch(() => undefined);
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return next;
  }

  /* ---------------- status ---------------- */

  async status(projectId: string): Promise<GitStatusResponse> {
    const repo = await this.repoOf(projectId);
    if ('isRepo' in repo) return repo;
    this.ensureWatch(projectId, repo);
    let untrackedMode: GitStatus['untrackedMode'] = 'all';
    const args = (mode: string) => ['status', '--porcelain=v2', '--branch', '-z', `--untracked-files=${mode}`, '--ignore-submodules=dirty'];
    let r = await this.git(repo, args('all'), { readOnly: true, maxBytes: STATUS_MAX_BYTES });
    if (r.truncated) {
      // Tisíce nesledovaných souborů (např. node_modules bez .gitignore) → adresáře jako celek.
      untrackedMode = 'normal';
      r = await this.git(repo, args('normal'), { readOnly: true, maxBytes: STATUS_MAX_BYTES });
    }
    if (r.code !== 0 || r.truncated) throw gitError('git status', r);
    const raw = parseStatusV2(r.stdout.toString('utf8'));

    const st: GitStatus = {
      isRepo: true,
      branch: raw.head,
      head: raw.oid ? raw.oid.slice(0, 7) : null,
      initial: raw.initial,
      upstream: raw.upstream,
      ahead: raw.ahead,
      behind: raw.behind,
      operation: this.operationOf(repo),
      staged: [],
      unstaged: [],
      untracked: [],
      conflicted: [],
      outside: { staged: 0, other: 0 },
      prefix: repo.prefix,
      truncated: false,
      untrackedMode,
    };
    const push = (list: GitChange[], c: GitChange) => {
      if (list.length >= MAX_LIST) st.truncated = true;
      else list.push(c);
    };
    for (const e of raw.entries) {
      const path = this.toProject(repo, e.path);
      if (path === null) {
        if (e.kind !== '?' && e.kind !== 'u' && e.xy[0] !== '.') st.outside.staged++;
        else st.outside.other++;
        continue;
      }
      const base = { path, origPath: this.toProject(repo, e.origPath), submodule: e.submodule };
      if (e.kind === 'u') push(st.conflicted, { ...base, status: 'U', conflict: e.xy });
      else if (e.kind === '?') push(st.untracked, { ...base, status: '?' });
      else {
        const [x, y] = [e.xy[0]!, e.xy[1]!];
        if (x !== '.') push(st.staged, { ...base, status: letter(x) });
        if (y !== '.') push(st.unstaged, { ...base, origPath: null, status: letter(y) });
      }
    }
    const byPath = (a: GitChange, b: GitChange) => a.path.localeCompare(b.path, 'cs');
    for (const l of [st.staged, st.unstaged, st.untracked, st.conflicted]) l.sort(byPath);
    return st;
  }

  private operationOf(repo: RepoInfo): GitOperation | null {
    const has = (n: string) => existsSync(resolve(repo.gitDir, n));
    if (has('rebase-merge') || has('rebase-apply')) return 'rebase';
    if (has('MERGE_HEAD')) return 'merge';
    if (has('CHERRY_PICK_HEAD')) return 'cherry-pick';
    if (has('REVERT_HEAD')) return 'revert';
    if (has('BISECT_LOG')) return 'bisect';
    return null;
  }

  /* ---------------- diff ---------------- */

  async diff(projectId: string, path: string, mode: GitDiffMode, origPath?: string): Promise<GitDiff> {
    const repo = await this.requireRepo(projectId);
    const rp = this.repoPath(repo, path);
    const orp = origPath ? this.repoPath(repo, origPath) : rp;
    const res: GitDiff = {
      path,
      mode,
      originalLabel: '',
      modifiedLabel: '',
      original: null,
      modified: null,
      binary: false,
      tooLarge: false,
      submodule: false,
    };
    type Side = { text: string | null; binary: boolean; tooLarge: boolean; submodule?: boolean };
    let a: Side;
    let b: Side;
    switch (mode) {
      case 'unstaged':
        res.originalLabel = 'Index (připraveno)';
        res.modifiedLabel = 'Pracovní strom';
        [a, b] = await Promise.all([this.blob(repo, `:${rp}`), this.workingFile(repo, path)]);
        break;
      case 'staged':
        res.originalLabel = 'HEAD';
        res.modifiedLabel = 'Index (připraveno)';
        [a, b] = await Promise.all([this.blob(repo, `HEAD:${orp}`), this.blob(repo, `:${rp}`)]);
        break;
      case 'untracked':
        res.originalLabel = '(nový soubor)';
        res.modifiedLabel = 'Pracovní strom';
        a = { text: null, binary: false, tooLarge: false };
        b = await this.workingFile(repo, path);
        break;
      case 'conflict':
        res.originalLabel = 'HEAD';
        res.modifiedLabel = 'Pracovní strom (s konfliktními značkami)';
        [a, b] = await Promise.all([this.blob(repo, `HEAD:${rp}`), this.workingFile(repo, path)]);
        break;
    }
    res.binary = a.binary || b.binary;
    res.tooLarge = a.tooLarge || b.tooLarge;
    res.submodule = !!b.submodule;
    if (!res.binary && !res.tooLarge && !res.submodule) {
      res.original = a.text;
      res.modified = b.text;
    }
    return res;
  }

  /** Obsah objektu (`HEAD:cesta`, `:cesta` = index). Neexistující → null. */
  private async blob(repo: RepoInfo, spec: string) {
    const r = await this.git(repo, ['cat-file', 'blob', spec], { readOnly: true, maxBytes: DIFF_MAX_BYTES });
    if (r.truncated) return { text: null, binary: false, tooLarge: true };
    if (r.code !== 0) return { text: null, binary: false, tooLarge: false };
    return decode(r.stdout);
  }

  /** Soubor v pracovním stromu (jen uvnitř projektu; symlink jako text cíle – stejně jako ho ukládá git). */
  private async workingFile(repo: RepoInfo, path: string) {
    const guard = new PathGuard(repo.root);
    const rel = guard.normalize(path);
    const abs = resolve(repo.root, rel);
    let st;
    try {
      st = await lstat(abs);
    } catch {
      return { text: null, binary: false, tooLarge: false };
    }
    if (st.isSymbolicLink()) return { text: await readlink(abs), binary: false, tooLarge: false };
    if (st.isDirectory()) return { text: null, binary: false, tooLarge: false, submodule: true };
    // Rodičovské adresáře nesmí vést ven z projektu.
    await guard.resolveRead(rel);
    if (st.size > DIFF_MAX_BYTES) return { text: null, binary: false, tooLarge: true };
    const fh = await open(abs, 'r');
    try {
      const buf = Buffer.alloc(st.size);
      const { bytesRead } = await fh.read(buf, 0, st.size, 0);
      return decode(buf.subarray(0, bytesRead));
    } finally {
      await fh.close();
    }
  }

  /* ---------------- operace ---------------- */

  async stage(projectId: string, paths: string[]): Promise<GitOpResult> {
    const repo = await this.requireRepo(projectId);
    const list = [...new Set(paths.map((p) => this.repoPath(repo, p)))];
    return this.mutate(projectId, repo, 'git add', async () => {
      const r = await this.git(repo, ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], { stdin: list.join('\0') });
      if (r.code !== 0) throw gitError('git add', r);
      return { output: gitOutput(r) };
    });
  }

  async unstage(projectId: string, paths: string[]): Promise<GitOpResult> {
    const repo = await this.requireRepo(projectId);
    const list = [...new Set(paths.map((p) => this.repoPath(repo, p)))];
    return this.mutate(projectId, repo, 'git restore --staged', async () => {
      const hasHead = (await this.git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'], { readOnly: true })).code === 0;
      // Bez prvního commitu není co obnovit – položky se jen vyjmou z indexu (soubory na disku zůstanou).
      const args = hasHead
        ? ['restore', '--staged', '--pathspec-from-file=-', '--pathspec-file-nul']
        : ['rm', '--cached', '-r', '-q', '--pathspec-from-file=-', '--pathspec-file-nul'];
      const r = await this.git(repo, args, { stdin: list.join('\0') });
      if (r.code !== 0) throw gitError('git restore --staged', r);
      return { output: gitOutput(r) };
    });
  }

  async commit(projectId: string, message: string): Promise<GitOpResult> {
    const repo = await this.requireRepo(projectId);
    if (!message.trim()) throw new ApiError(400, 'BAD_REQUEST', 'Zpráva commitu nesmí být prázdná.');
    return this.mutate(projectId, repo, 'git commit', async () => {
      // Zpráva přes stdin; --cleanup=whitespace: řádky s # zůstanou tak, jak je uživatel napsal.
      const r = await this.git(repo, ['commit', '--file=-', '--cleanup=whitespace'], { stdin: message, timeoutMs: COMMIT_TIMEOUT_MS });
      if (r.code !== 0) throw gitError('git commit', r);
      const h = await this.git(repo, ['rev-parse', '--short', 'HEAD'], { readOnly: true });
      const commit = h.stdout.toString('utf8').trim();
      const first = message.trim().split('\n')[0]!;
      this.output.add(projectId, 'info', 'git', `Commit ${commit}: ${first.length > 100 ? `${first.slice(0, 100)}…` : first}`);
      const out = gitOutput(r);
      return { output: out, commit };
    });
  }

  async fetch(projectId: string): Promise<GitOpResult> {
    const repo = await this.requireRepo(projectId);
    return this.network(projectId, repo, 'git fetch', ['fetch']);
  }

  async pull(projectId: string): Promise<GitOpResult> {
    const repo = await this.requireRepo(projectId);
    // Jen fast-forward: nikdy nevzniká merge commit ani konflikt bez vědomí uživatele.
    return this.network(projectId, repo, 'git pull', ['pull', '--ff-only']);
  }

  async push(projectId: string, setUpstream: boolean): Promise<GitOpResult> {
    const repo = await this.requireRepo(projectId);
    if (!setUpstream) return this.network(projectId, repo, 'git push', ['push']);
    const branch = await this.currentBranch(repo);
    if (!branch) throw new ApiError(409, 'GIT_FAILED', 'Odpojená HEAD (detached) – není větev, kterou pushnout.');
    const remotes = await this.remotes(repo);
    const remote = remotes.includes('origin') ? 'origin' : remotes[0];
    if (!remote) throw new ApiError(409, 'GIT_FAILED', 'Repozitář nemá žádný vzdálený repozitář (remote). Přidej ho v terminálu: git remote add origin <url>.');
    // Žádné --force: odmítnutý push se jen oznámí.
    return this.network(projectId, repo, `git push -u ${remote} ${branch}`, ['push', '--set-upstream', '--', remote, branch]);
  }

  async branches(projectId: string): Promise<GitBranches> {
    const repo = await this.requireRepo(projectId);
    const r = await this.git(repo, ['for-each-ref', '--format=%(refname)%00%(upstream:short)%00%(symref)', 'refs/heads', 'refs/remotes'], {
      readOnly: true,
    });
    if (r.code !== 0) throw gitError('git for-each-ref', r);
    const res: GitBranches = { current: await this.currentBranch(repo), local: [], remote: [], remotes: await this.remotes(repo) };
    for (const line of r.stdout.toString('utf8').split('\n')) {
      if (!line) continue;
      const [ref = '', upstream = '', symref = ''] = line.split('\0');
      if (symref) continue; // origin/HEAD
      if (ref.startsWith('refs/heads/')) res.local.push({ name: ref.slice(11), upstream: upstream || null });
      else if (ref.startsWith('refs/remotes/')) res.remote.push(ref.slice(13));
    }
    res.local.sort((a, b) => a.name.localeCompare(b.name, 'cs'));
    res.remote.sort((a, b) => a.localeCompare(b, 'cs'));
    return res;
  }

  async switchBranch(projectId: string, branch: string, create: boolean): Promise<GitOpResult> {
    const repo = await this.requireRepo(projectId);
    const chk = await this.git(repo, ['check-ref-format', '--branch', branch], { readOnly: true });
    if (chk.code !== 0) throw new ApiError(400, 'INVALID_BRANCH', `„${branch}“ není platný název větve.`);
    const op = create ? `git switch -c ${branch}` : `git switch ${branch}`;
    return this.mutate(projectId, repo, op, async () => {
      // Bez --discard-changes / --force: git sám odmítne přepnutí, které by přepsalo změny.
      const r = await this.git(repo, create ? ['switch', '--create', branch] : ['switch', branch]);
      if (r.code !== 0) throw gitError(op, r);
      this.output.add(projectId, 'info', 'git', create ? `Vytvořena a aktivní větev ${branch}.` : `Přepnuto na větev ${branch}.`);
      return { output: gitOutput(r) };
    });
  }

  /* ---------------- destruktivní operace (vždy s potvrzením v UI i API) ---------------- */

  /** Nesledované položky projektu → koš IDE. */
  private async trashUntracked(projectId: string, repo: RepoInfo, paths: string[]): Promise<{ dir: string; moved: number }> {
    const guard = new PathGuard(repo.root);
    const items: { abs: string; rel: string }[] = [];
    for (const p of paths) {
      const { rel, abs } = await guard.resolveExistingForWrite(p, { allowSymlink: true });
      items.push({ abs, rel });
    }
    return this.trash.move(projectId, items);
  }

  /**
   * Zahodit změny: sledované soubory se vrátí do stavu v indexu (`git restore --worktree`; připravené změny zůstanou),
   * nesledované se přesunou do koše IDE. Konflikty se odmítnou.
   */
  async discard(projectId: string, paths: string[]): Promise<GitOpResult> {
    const repo = await this.requireRepo(projectId);
    const wanted = [...new Set(paths.map((p) => new PathGuard(repo.root).normalize(p)))];
    for (const p of wanted) this.repoPath(repo, p);
    return this.mutate(projectId, repo, 'zahodit změny', async () => {
      const st = await this.status(projectId);
      if (!('branch' in st)) throw new ApiError(404, 'NOT_A_GIT_REPO', 'Projekt není Git repozitář.');
      const strip = (p: string) => p.replace(/\/+$/, '');
      const untracked = new Set(st.untracked.map((c) => strip(c.path)));
      const unstaged = new Set(st.unstaged.map((c) => c.path));
      const conflicted = new Set(st.conflicted.map((c) => c.path));
      const restore: string[] = [];
      const toTrash: string[] = [];
      for (const p of wanted) {
        if (conflicted.has(p)) throw new ApiError(409, 'CONFLICT', `${p} je v konfliktu – vyřeš ho, nebo ukonči merge v terminálu.`);
        if (untracked.has(p)) toTrash.push(p);
        else if (unstaged.has(p)) restore.push(p);
      }
      if (!restore.length && !toTrash.length) throw new ApiError(409, 'CONFLICT', 'Vybrané soubory nemají žádné nepřipravené změny.');
      let out = '';
      if (restore.length) {
        const r = await this.git(repo, ['restore', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'], {
          stdin: restore.map((p) => repo.prefix + p).join('\0'),
        });
        if (r.code !== 0) throw gitError('git restore', r);
        out = gitOutput(r);
      }
      let trashDir: string | undefined;
      if (toTrash.length) {
        const t = await this.trashUntracked(projectId, repo, toTrash);
        if (t.moved) trashDir = t.dir;
      }
      const parts = [];
      if (restore.length) parts.push(`zahozeny změny ${restore.length} ${restore.length === 1 ? 'souboru' : 'souborů'}`);
      if (trashDir) parts.push(`${toTrash.length} nesledovaných přesunuto do koše ${trashDir}`);
      this.output.add(
        projectId,
        'warn',
        'git',
        `${parts.join('; ')}: ${[...restore, ...toTrash].slice(0, 10).join(', ')}${restore.length + toTrash.length > 10 ? ' …' : ''}`,
      );
      return { output: out, trashDir };
    });
  }

  async stashes(projectId: string): Promise<GitStash[]> {
    const repo = await this.requireRepo(projectId);
    const r = await this.git(repo, ['stash', 'list', '--format=%H%x00%gd%x00%gs%x00%cI'], { readOnly: true });
    if (r.code !== 0) throw gitError('git stash list', r);
    const list: GitStash[] = [];
    for (const line of r.stdout.toString('utf8').split('\n')) {
      if (!line) continue;
      const [hash = '', ref = '', message = '', date = ''] = line.split('\0');
      const m = /^stash@\{(\d+)\}$/.exec(ref);
      if (m) list.push({ index: Number(m[1]), hash, message, date });
    }
    return list;
  }

  /** Ověří, že stash@{index} je pořád ten, který uživatel viděl (indexy se posouvají). */
  private async stashRef(repo: RepoInfo, index: number, hash: string): Promise<string> {
    const ref = `stash@{${index}}`;
    const r = await this.git(repo, ['rev-parse', '--verify', '--quiet', ref], { readOnly: true });
    if (r.code !== 0 || r.stdout.toString('utf8').trim() !== hash) {
      throw new ApiError(409, 'STATE_CHANGED', 'Seznam stashů se mezitím změnil – obnov ho a zkus to znovu.');
    }
    return ref;
  }

  async stashPush(projectId: string, message: string | undefined, includeUntracked: boolean): Promise<GitOpResult> {
    const repo = await this.requireRepo(projectId);
    return this.mutate(projectId, repo, 'git stash', async () => {
      const args = ['stash', 'push'];
      if (includeUntracked) args.push('--include-untracked');
      if (message?.trim()) args.push('--message', message.trim());
      // projekt jako podadresář repozitáře: jen jeho soubory (cesta explicitně doslovně, viz magicPathspecs)
      if (repo.prefix) args.push('--', `:(literal)${repo.prefix.replace(/\/+$/, '')}`);
      const r = await this.git(repo, args, { magicPathspecs: true });
      if (r.code !== 0) throw gitError('git stash', r);
      const out = gitOutput(r);
      if (/No local changes to save/i.test(out)) throw new ApiError(409, 'NOTHING_TO_STASH', 'Není co uložit – žádné necommitnuté změny.');
      this.output.add(projectId, 'info', 'git', `Změny uloženy do stash${message?.trim() ? `: ${message.trim()}` : ''}.`);
      return { output: out };
    });
  }

  async stashApply(projectId: string, index: number, hash: string, pop: boolean): Promise<GitOpResult> {
    const repo = await this.requireRepo(projectId);
    const op = pop ? 'git stash pop' : 'git stash apply';
    return this.mutate(projectId, repo, op, async () => {
      const ref = await this.stashRef(repo, index, hash);
      const r = await this.git(repo, ['stash', pop ? 'pop' : 'apply', ref], { magicPathspecs: true });
      if (r.code !== 0) {
        // při konfliktu git změny částečně aplikuje a stash ponechá
        throw gitError(op, r);
      }
      this.output.add(projectId, 'info', 'git', `${pop ? 'Stash obnoven a odebrán' : 'Stash aplikován'} (${ref}).`);
      return { output: gitOutput(r) };
    });
  }

  async stashDrop(projectId: string, index: number, hash: string): Promise<GitOpResult> {
    const repo = await this.requireRepo(projectId);
    return this.mutate(projectId, repo, 'git stash drop', async () => {
      const ref = await this.stashRef(repo, index, hash);
      const r = await this.git(repo, ['stash', 'drop', ref]);
      if (r.code !== 0) throw gitError('git stash drop', r);
      this.output.add(projectId, 'warn', 'git', `Stash ${ref} smazán (commit ${hash.slice(0, 7)} jde dočasně najít přes git fsck --unreachable).`);
      return { output: gitOutput(r) };
    });
  }

  /** Náhled „Srovnat s remote“: co reset --hard na upstream zahodí. */
  async resetPreview(projectId: string): Promise<GitResetPreview> {
    const repo = await this.requireRepo(projectId);
    const st = await this.status(projectId);
    if (!('branch' in st)) throw new ApiError(404, 'NOT_A_GIT_REPO', 'Projekt není Git repozitář.');
    if (!st.branch) throw new ApiError(409, 'GIT_FAILED', 'Odpojená HEAD (detached) – není větev se vzdálenou větví.');
    if (!st.upstream) throw new ApiError(409, 'GIT_NO_UPSTREAM', `Větev ${st.branch} nemá upstream – není s čím srovnat.`);
    const hashes = await this.git(repo, ['rev-parse', 'HEAD', '@{upstream}'], { readOnly: true });
    if (hashes.code !== 0) throw gitError('git rev-parse', hashes);
    const [head = '', upstreamHash = ''] = hashes.stdout.toString('utf8').trim().split('\n');
    const lg = await this.git(repo, ['log', '--format=%H%x00%s', '@{upstream}..HEAD'], { readOnly: true, maxBytes: 1024 * 1024 });
    const lostAll = lg.code === 0 ? lg.stdout.toString('utf8').split('\n').filter(Boolean) : [];
    const changed = [...new Set([...st.staged, ...st.unstaged, ...st.conflicted].map((c) => c.path))];
    return {
      branch: st.branch,
      upstream: st.upstream,
      head,
      upstreamHash,
      lost: lostAll.slice(0, 50).map((l) => {
        const [hash = '', subject = ''] = l.split('\0');
        return { hash: hash.slice(0, 7), subject };
      }),
      lostTotal: lostAll.length,
      behind: st.behind ?? 0,
      changed: changed.slice(0, 200),
      changedTotal: changed.length,
      changedOutside: st.outside.staged + st.outside.other,
      untracked: st.untracked.map((c) => c.path).slice(0, 200),
      untrackedTotal: st.untracked.length,
      operation: st.operation,
      prefix: repo.prefix,
    };
  }

  /**
   * Srovnat s remote = `git reset --hard @{upstream}` (jako „clean“). Odmítne se, pokud se HEAD nebo upstream od náhledu změnily.
   * Volitelně nejdřív uloží změny sledovaných souborů do stash a nesledované soubory projektu přesune do koše IDE.
   */
  async resetToUpstream(projectId: string, o: { head: string; upstreamHash: string; backup: boolean; removeUntracked: boolean }): Promise<GitOpResult> {
    const repo = await this.requireRepo(projectId);
    return this.mutate(projectId, repo, 'git reset --hard', async () => {
      const pv = await this.resetPreview(projectId);
      if (pv.head !== o.head || pv.upstreamHash !== o.upstreamHash) {
        throw new ApiError(409, 'STATE_CHANGED', 'Repozitář se od náhledu změnil (nový commit nebo fetch) – zkontroluj náhled znovu.');
      }
      const notes: string[] = [];
      if (o.backup && (pv.changed.length || pv.changedOutside)) {
        const r = await this.git(repo, ['stash', 'push', '--message', `WSL Studio: záloha před reset --hard na ${pv.upstream} (${new Date().toISOString()})`], {
          magicPathspecs: true,
        });
        if (r.code !== 0) throw gitError('git stash (záloha)', r);
        if (!/No local changes to save/i.test(gitOutput(r))) notes.push('necommitnuté změny uloženy do stash');
      }
      const r = await this.git(repo, ['reset', '--hard', pv.upstreamHash]);
      if (r.code !== 0) throw gitError('git reset --hard', r);
      let trashDir: string | undefined;
      if (o.removeUntracked && pv.untracked.length) {
        const st = await this.status(projectId);
        const list = 'branch' in st ? st.untracked.map((c) => c.path) : [];
        if (list.length) {
          const t = await this.trashUntracked(projectId, repo, list);
          if (t.moved) {
            trashDir = t.dir;
            notes.push(`${t.moved} nesledovaných přesunuto do koše ${t.dir}`);
          }
        }
      }
      this.output.add(
        projectId,
        'warn',
        'git',
        `Větev ${pv.branch} srovnána s ${pv.upstream} (${pv.upstreamHash.slice(0, 7)}). Předchozí HEAD ${pv.head.slice(0, 7)} – vrátíš ho: git reset --hard ${pv.head.slice(0, 12)}${notes.length ? `; ${notes.join('; ')}` : ''}.`,
      );
      return { output: gitOutput(r), trashDir };
    });
  }

  private async currentBranch(repo: RepoInfo): Promise<string | null> {
    const r = await this.git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { readOnly: true });
    return r.code === 0 ? r.stdout.toString('utf8').trim() || null : null;
  }

  private async remotes(repo: RepoInfo): Promise<string[]> {
    const r = await this.git(repo, ['remote'], { readOnly: true });
    return r.code === 0 ? r.stdout.toString('utf8').split('\n').filter(Boolean) : [];
  }

  private async network(projectId: string, repo: RepoInfo, op: string, args: string[]): Promise<GitOpResult> {
    return this.mutate(projectId, repo, op, async () => {
      this.output.add(projectId, 'info', 'git', `${op}…`);
      const r = await this.git(repo, args, { network: true });
      if (r.code !== 0) throw gitError(op, r);
      const out = gitOutput(r);
      this.output.add(projectId, 'info', 'git', `${op}: hotovo${out ? ` – ${lastLine(out)}` : ''}`);
      return { output: out };
    });
  }

  /** Serializovaná mutace: chyby jdou i do Výstupu, po dokončení signál `changed`. */
  private async mutate<T>(projectId: string, repo: RepoInfo, op: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await this.enqueue(repo, fn);
    } catch (err) {
      if (err instanceof ApiError) this.output.add(projectId, 'error', 'git', err.message);
      else log.error('git', `${op}: ${(err as Error).message}`);
      throw err;
    } finally {
      this.emit('changed', projectId);
    }
  }

  /* ---------------- sledování .git ---------------- */

  /** Odběr projektu (okno ho má otevřený) → sledovat HEAD, index a refs jeho repozitáře. */
  acquire(projectId: string): void {
    let w = this.watches.get(projectId);
    if (!w) {
      w = { refs: 0, key: null, watcher: null, timer: null, closeTimer: null, starting: null };
      this.watches.set(projectId, w);
    }
    w.refs++;
    if (w.closeTimer) {
      clearTimeout(w.closeTimer);
      w.closeTimer = null;
    }
    void this.repoOf(projectId)
      .then((repo) => {
        if (!('isRepo' in repo)) this.ensureWatch(projectId, repo);
      })
      .catch(() => undefined);
  }

  release(projectId: string): void {
    const w = this.watches.get(projectId);
    if (!w) return;
    w.refs = Math.max(0, w.refs - 1);
    if (w.refs === 0 && !w.closeTimer) {
      w.closeTimer = setTimeout(() => void this.closeWatch(projectId), IDLE_CLOSE_MS);
      w.closeTimer.unref();
    }
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.watches.keys()].map((id) => this.closeWatch(id)));
  }

  private async closeWatch(projectId: string): Promise<void> {
    const w = this.watches.get(projectId);
    if (!w) return;
    this.watches.delete(projectId);
    if (w.timer) clearTimeout(w.timer);
    if (w.closeTimer) clearTimeout(w.closeTimer);
    await w.starting?.catch(() => undefined);
    await w.watcher?.close().catch(() => undefined);
  }

  /** Spustí (nebo přesměruje) sledování, pokud projekt někdo odebírá. Repo mohlo vzniknout až později (`git init`). */
  private ensureWatch(projectId: string, repo: RepoInfo): void {
    const w = this.watches.get(projectId);
    if (!w || w.refs === 0) return;
    const key = `${repo.gitDir}\0${repo.commonDir}`;
    if (w.key === key) return;
    w.key = key;
    const prev = w.watcher;
    w.watcher = null;
    w.starting = (async () => {
      await prev?.close().catch(() => undefined);
      const type = await fsTypeOf(repo.gitDir);
      if (this.watches.get(projectId) !== w || w.key !== key) return;
      const polling = type === '9p' || type === 'drvfs' || type === 'v9fs';
      // Běžné repo: refs/ a packed-refs leží v gitDir. Worktree: ve sdíleném common dir.
      const targets = repo.commonDir === repo.gitDir ? [repo.gitDir] : [repo.gitDir, resolve(repo.commonDir, 'refs'), resolve(repo.commonDir, 'packed-refs')];
      const watcher = watch(targets, {
        ignoreInitial: true,
        followSymlinks: false,
        usePolling: polling,
        interval: 1500,
        // gitDir jen přímé soubory (HEAD, index, MERGE_HEAD…); refs/ do hloubky
        depth: 6,
        ignored: (p: string) => {
          if (p.endsWith('.lock')) return true;
          if (p.startsWith(repo.gitDir + '/')) {
            const rest = p.slice(repo.gitDir.length + 1);
            if (rest.includes('/')) return !rest.startsWith('refs/');
            return /^(objects|logs|hooks|info|lfs|modules|worktrees|rr-cache|subtree-cache)$/.test(rest);
          }
          return false;
        },
      });
      watcher.on('all', () => this.signal(projectId));
      watcher.on('error', (err) => log.warn('git', `Sledování .git selhalo: ${(err as Error).message}`));
      w.watcher = watcher;
    })().catch((err) => log.warn('git', `Sledování .git nelze spustit: ${(err as Error).message}`));
  }

  private signal(projectId: string): void {
    const w = this.watches.get(projectId);
    if (!w) return;
    if (w.timer) clearTimeout(w.timer);
    w.timer = setTimeout(() => {
      w.timer = null;
      this.emit('changed', projectId);
    }, WATCH_DEBOUNCE_MS);
  }
}

function letter(c: string): GitFileStatus {
  return (['M', 'A', 'D', 'R', 'C', 'T'].includes(c) ? c : 'M') as GitFileStatus;
}

function decode(buf: Buffer): { text: string | null; binary: boolean; tooLarge: boolean } {
  if (buf.subarray(0, 8000).includes(0)) return { text: null, binary: true, tooLarge: false };
  return { text: buf.toString('utf8'), binary: false, tooLarge: false };
}

function lastLine(text: string): string {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const l = lines.at(-1) ?? '';
  return l.length > 200 ? `${l.slice(0, 200)}…` : l;
}
