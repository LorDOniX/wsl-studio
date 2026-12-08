import { useEffect, useRef, useState } from 'preact/hooks';
import { CaseSensitive, ChevronDown, ChevronRight, ListCollapse, RefreshCw, Regex, SlidersHorizontal, WholeWord } from 'lucide-preact';
import type { ContentSearchMatch } from '@wsls/shared';
import { health } from '../../app/store';
import { openFile } from '../editor/editor-store';
import { FileIcon } from '../explorer/file-icons';
import { contentError, contentLoading, contentQuery, contentResult, queryKey, runContentSearch, type ContentQueryState } from './content-search-store';

const nf = new Intl.NumberFormat('cs');

/** Náhled řádku se zvýrazněnými shodami. */
function Preview({ m }: { m: ContentSearchMatch }) {
  const parts: preact.JSX.Element[] = [];
  let pos = 0;
  m.ranges.forEach(([a, b], i) => {
    if (a > pos) parts.push(<span key={`t${i}`}>{m.text.slice(pos, a)}</span>);
    if (b > a) parts.push(<mark key={`m${i}`}>{m.text.slice(a, b)}</mark>);
    pos = Math.max(pos, b);
  });
  if (pos < m.text.length) parts.push(<span key="end">{m.text.slice(pos)}</span>);
  return (
    <>
      {m.cutStart && '…'}
      {parts}
      {m.cutEnd && '…'}
    </>
  );
}

function Toggle({ on, title, onClick, children }: { on: boolean; title: string; onClick: () => void; children: preact.ComponentChildren }) {
  return (
    <button type="button" class={`search-toggle${on ? ' on' : ''}`} title={title} aria-pressed={on} onClick={onClick}>
      {children}
    </button>
  );
}

/** Hledání v obsahu souborů projektu (rg) – levý panel, režim „V obsahu“. */
export function ContentSearch({ projectId, focusTick }: { projectId: string; focusTick: number }) {
  const q = contentQuery.value;
  const [showGlobs, setShowGlobs] = useState(Boolean(q.include || q.exclude));
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const inputRef = useRef<HTMLInputElement>(null);
  const rgMissing = health.value ? !health.value.tools.rg.available : false;

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusTick]);

  // hledání s prodlevou po psaní; nový dotaz zruší předchozí
  const key = queryKey(projectId, q);
  useEffect(() => {
    if (rgMissing) return;
    const t = window.setTimeout(() => void runContentSearch(projectId), 300);
    return () => clearTimeout(t);
  }, [key, rgMissing]);

  const set = (patch: Partial<ContentQueryState>) => (contentQuery.value = { ...contentQuery.value, ...patch });
  const result = contentResult.value?.projectId === projectId ? contentResult.value.res : null;
  const stale = contentResult.value && contentResult.value.key !== key;
  const fileCount = result?.files.length ?? 0;

  return (
    <>
      <div class="search-box">
        <div class="search-input-wrap">
          <input
            ref={inputRef}
            class="input"
            placeholder="Hledat v obsahu (Ctrl+Shift+F)…"
            value={q.q}
            disabled={rgMissing}
            onInput={(e) => set({ q: (e.target as HTMLInputElement).value })}
            onKeyDown={(e) => e.key === 'Enter' && void runContentSearch(projectId, true)}
            aria-label="Hledaný text"
          />
          <div class="search-toggles">
            <Toggle on={q.case} title="Rozlišovat velikost písmen" onClick={() => set({ case: !q.case })}>
              <CaseSensitive size={15} />
            </Toggle>
            <Toggle on={q.word} title="Celá slova" onClick={() => set({ word: !q.word })}>
              <WholeWord size={15} />
            </Toggle>
            <Toggle on={q.regex} title="Regulární výraz (syntaxe ripgrep / Rust regex)" onClick={() => set({ regex: !q.regex })}>
              <Regex size={15} />
            </Toggle>
          </div>
        </div>
        <div class="search-row">
          <button class="link-btn small" onClick={() => setShowGlobs(!showGlobs)} aria-expanded={showGlobs}>
            <SlidersHorizontal size={12} /> Zahrnout / vyloučit
          </button>
          <div class="topbar-spacer" />
          <button class="icon-btn" title="Hledat znovu" disabled={!q.q.trim() || rgMissing} onClick={() => void runContentSearch(projectId, true)}>
            <RefreshCw size={13} class={contentLoading.value ? 'spin' : ''} />
          </button>
          <button
            class="icon-btn"
            title="Sbalit vše"
            disabled={!fileCount}
            onClick={() => setCollapsed(collapsed.size ? new Set() : new Set(result?.files.map((f) => f.path)))}
          >
            <ListCollapse size={13} />
          </button>
        </div>
        {showGlobs && (
          <>
            <input
              class="input small-input"
              placeholder="zahrnout, např. src/**, *.ts"
              value={q.include}
              onInput={(e) => set({ include: (e.target as HTMLInputElement).value })}
              aria-label="Soubory k zahrnutí"
            />
            <input
              class="input small-input"
              placeholder="vyloučit, např. *.test.ts, docs/**"
              value={q.exclude}
              onInput={(e) => set({ exclude: (e.target as HTMLInputElement).value })}
              aria-label="Soubory k vyloučení"
            />
          </>
        )}
        {rgMissing ? (
          <div class="field-error small">
            Hledání v obsahu vyžaduje ripgrep: <span class="mono">sudo apt install ripgrep</span>
          </div>
        ) : (
          <div class="muted small search-summary" aria-live="polite">
            {contentLoading.value && 'Hledám…'}
            {!contentLoading.value && contentError.value && <span class="field-error pre-wrap">{contentError.value}</span>}
            {!contentLoading.value && !contentError.value && result && q.q.trim() && (
              <span class={stale ? 'stale' : ''}>
                {result.totalMatches === 0
                  ? 'Nic nenalezeno.'
                  : `${nf.format(result.totalMatches)} ${result.totalMatches === 1 ? 'shoda' : result.totalMatches < 5 ? 'shody' : 'shod'} v ${nf.format(fileCount)} ${fileCount === 1 ? 'souboru' : 'souborech'}`}
                {` · ${nf.format(result.elapsedMs)} ms`}
              </span>
            )}
            {!q.q.trim() && 'Respektuje .gitignore a vyloučené složky z konfigurace; soubory nad 2 MB a binární se přeskočí.'}
          </div>
        )}
        {result?.truncated && <div class="warn-text small">Zobrazeno prvních 1 000 shod (max. 50 na soubor) – upřesni dotaz.</div>}
        {result?.timedOut && <div class="warn-text small">Hledání nedoběhlo do 10 s – výsledky jsou neúplné.</div>}
      </div>
      <div class="search-results content-results" role="tree">
        {result?.files.map((f) => {
          const slash = f.path.lastIndexOf('/');
          const name = f.path.slice(slash + 1);
          const dir = slash >= 0 ? f.path.slice(0, slash) : '';
          const isCollapsed = collapsed.has(f.path);
          const toggle = () => {
            const next = new Set(collapsed);
            if (isCollapsed) next.delete(f.path);
            else next.add(f.path);
            setCollapsed(next);
          };
          return (
            <div key={f.path} class="content-file" role="treeitem" aria-expanded={!isCollapsed} data-search-file={f.path}>
              <div class="search-item content-file-head" onClick={toggle} title={f.path}>
                {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                <FileIcon name={name} />
                <span class="search-name">{name}</span>
                <span class="search-dir">{dir}</span>
                <span class="count-badge">{f.matches.length}</span>
              </div>
              {!isCollapsed &&
                f.matches.map((m) => (
                  <div
                    key={`${m.line}:${m.col}`}
                    class="search-item content-match"
                    title={`${f.path}:${m.line}:${m.col}`}
                    onClick={() => void openFile(projectId, f.path, { reveal: { line: m.line, col: m.col, length: m.length } })}
                  >
                    <span class="content-line">{m.line}</span>
                    <span class="content-text">
                      <Preview m={m} />
                    </span>
                  </div>
                ))}
            </div>
          );
        })}
      </div>
    </>
  );
}
