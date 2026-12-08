import { useEffect, useRef, useState } from 'preact/hooks';
import { CaseSensitive, ChevronDown, ChevronRight, ListCollapse, RefreshCw, Regex, Replace, ReplaceAll, SlidersHorizontal, WholeWord, X } from 'lucide-preact';
import { buildMatcher, previewReplacements, type ContentSearchFile, type ContentSearchMatch, type ReplaceQuery } from '@wsls/shared';
import { health, notify, notifyError } from '../../app/store';
import { confirmDialog } from '../../components/Dialog';
import { openFile, openFiles } from '../editor/editor-store';
import { FileIcon } from '../explorer/file-icons';
import {
  contentError,
  contentLoading,
  contentQuery,
  contentResult,
  fileMatchInfo,
  queryKey,
  replaceBusy,
  replaceInFiles,
  replaceOpen,
  replaceText,
  runContentSearch,
  type ContentQueryState,
} from './content-search-store';

const nf = new Intl.NumberFormat('cs');

/** Náhled řádku se zvýrazněnými shodami; s `replace` škrtnutý původní text a za ním náhrada. */
function Preview({ m, replace }: { m: ContentSearchMatch; replace?: { q: ReplaceQuery; text: string } }) {
  const parts: preact.JSX.Element[] = [];
  let pos = 0;
  const repl = replace ? previewReplacements(m.text, m.ranges, replace.q, replace.text) : null;
  m.ranges.forEach(([a, b], i) => {
    if (a > pos) parts.push(<span key={`t${i}`}>{m.text.slice(pos, a)}</span>);
    if (b > a) {
      if (!repl) parts.push(<mark key={`m${i}`}>{m.text.slice(a, b)}</mark>);
      else {
        const r = repl[i];
        parts.push(
          <del key={`d${i}`} class="replace-old">
            {m.text.slice(a, b)}
          </del>,
          r === null || r === undefined ? (
            <ins key={`i${i}`} class="replace-new unknown" title="Náhled náhrady není k dispozici – výsledek ověří server před zápisem">
              ?
            </ins>
          ) : (
            <ins key={`i${i}`} class="replace-new">
              {r}
            </ins>
          ),
        );
      }
    }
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
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  useEffect(() => setDismissed(new Set()), [result]);
  const files = result?.files.filter((f) => !dismissed.has(f.path)) ?? [];
  const fileCount = files.length;
  const shownMatches = result ? files.reduce((a, f) => a + fileMatchInfo(result, f).expected, 0) : 0;
  const rq = contentResult.value?.query;
  const replaceQuery: ReplaceQuery | null = rq ? { q: rq.q, regex: rq.regex, case: rq.case, word: rq.word } : null;
  let replaceError: string | null = null;
  if (replaceOpen.value && replaceQuery) {
    try {
      buildMatcher(replaceQuery);
    } catch (err) {
      replaceError = `Výraz nejde použít pro nahrazení (JS regex): ${(err as Error).message}`;
    }
  }
  const showReplace = replaceOpen.value && result && !stale && !replaceError && replaceQuery ? { q: replaceQuery, text: replaceText.value } : undefined;

  const doReplace = async (targets: ContentSearchFile[]) => {
    if (!result || !replaceQuery || stale || replaceBusy.value) return;
    const dirty = new Set(
      Object.values(openFiles.value)
        .filter((o) => o.projectId === projectId && o.dirty)
        .map((o) => o.path),
    );
    const skipDirty = targets.filter((f) => dirty.has(f.path));
    const list = targets.filter((f) => !dirty.has(f.path));
    if (!list.length) return notify('warn', 'Vybrané soubory mají v editoru neuložené změny – nejdřív je ulož nebo zahoď.');
    const count = list.reduce((a, f) => a + fileMatchInfo(result, f).expected, 0);
    const capped = list.some((f) => fileMatchInfo(result, f).capped);
    const r = replaceText.value;
    const ok = await confirmDialog({
      title: `Nahradit ${nf.format(count)}${capped ? '+' : ''} ${count === 1 ? 'shodu' : count < 5 ? 'shody' : 'shod'} v ${nf.format(list.length)} ${list.length === 1 ? 'souboru' : 'souborech'}?`,
      message: (
        <>
          <p>
            <code>{replaceQuery.q}</code> → {r ? <code>{r}</code> : <i>(prázdné – shody se smažou)</i>}
            {replaceQuery.regex ? ' (regulární výraz)' : ''}
          </p>
          <ul class="git-path-list">
            {list.slice(0, 12).map((f) => (
              <li key={f.path}>
                <code>{f.path}</code> <span class="muted">({fileMatchInfo(result, f).expected})</span>
              </li>
            ))}
            {list.length > 12 && <li class="muted">… a dalších {list.length - 12}</li>}
          </ul>
          {(result.truncated || result.timedOut) && (
            <p class="warn-text">Výsledky hledání jsou neúplné – nahradí se jen v zobrazených souborech (v posledním i shody nad limit).</p>
          )}
          {skipDirty.length > 0 && <p class="warn-text">Přeskočí se {skipDirty.length} souborů s neuloženými změnami v editoru.</p>}
          <p class="muted small">
            Soubory se hned zapíší na disk; v IDE to nejde vrátit (soubory v Gitu vrátíš přes Zahodit změny). Soubory, které se od hledání změnily, se přeskočí.
          </p>
        </>
      ),
      confirmLabel: 'Nahradit',
      danger: true,
    });
    if (!ok) return;
    try {
      const res = await replaceInFiles(projectId, list);
      if (!res) return;
      const skipped = res.results.filter((x) => x.status !== 'replaced');
      notify(
        skipped.length ? 'warn' : 'info',
        `Nahrazeno ${nf.format(res.replacedMatches)} shod v ${nf.format(res.replacedFiles)} souborech.` +
          (skipped.length ? ` Přeskočeno ${skipped.length} (${skipped[0]!.path}: ${skipped[0]!.reason ?? skipped[0]!.status}) – podrobnosti ve Výstupu.` : ''),
        skipped.length ? 12000 : 4000,
      );
    } catch (err) {
      notifyError('Nahrazení', err);
    }
    await runContentSearch(projectId, true);
  };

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
        {replaceOpen.value && (
          <div class="search-input-wrap replace-wrap">
            <input
              class="input"
              placeholder={q.regex ? 'Nahradit za ($1, $<jméno>, $&)…' : 'Nahradit za…'}
              value={replaceText.value}
              maxLength={2000}
              onInput={(e) => (replaceText.value = (e.target as HTMLInputElement).value.replace(/[\u0000-\u0008\u000a-\u001f\u007f]/g, ''))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void doReplace(files);
              }}
              aria-label="Nahradit za"
            />
            <div class="search-toggles">
              <button
                type="button"
                class="search-toggle"
                title="Nahradit vše (Ctrl+Enter)"
                aria-label="Nahradit vše"
                disabled={!showReplace || !fileCount || replaceBusy.value}
                onClick={() => void doReplace(files)}
              >
                <ReplaceAll size={15} />
              </button>
            </div>
          </div>
        )}
        {replaceOpen.value && replaceError && <div class="field-error small">{replaceError}</div>}
        {replaceOpen.value && stale && result && <div class="warn-text small">Výsledky neodpovídají dotazu – před nahrazením hledej znovu (Enter).</div>}
        <div class="search-row">
          <button class="link-btn small" onClick={() => setShowGlobs(!showGlobs)} aria-expanded={showGlobs}>
            <SlidersHorizontal size={12} /> Zahrnout / vyloučit
          </button>

          <div class="topbar-spacer" />
          <button
            class={`icon-btn${replaceOpen.value ? ' active' : ''}`}
            title="Nahradit v souborech (Ctrl+Shift+H)"
            aria-label="Nahradit v souborech"
            aria-pressed={replaceOpen.value}
            onClick={() => (replaceOpen.value = !replaceOpen.value)}
          >
            <Replace size={13} />
          </button>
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
                  : `${nf.format(shownMatches)} ${shownMatches === 1 ? 'shoda' : shownMatches < 5 ? 'shody' : 'shod'} v ${nf.format(fileCount)} ${fileCount === 1 ? 'souboru' : 'souborech'}`}
                {dismissed.size > 0 && ` (vynecháno ${dismissed.size})`}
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
        {files.map((f) => {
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
                {showReplace && (
                  <span class="content-file-actions">
                    <button
                      class="icon-btn"
                      title="Nahradit v tomto souboru"
                      aria-label={`Nahradit v souboru ${f.path}`}
                      disabled={replaceBusy.value}
                      onClick={(e) => {
                        e.stopPropagation();
                        void doReplace([f]);
                      }}
                    >
                      <Replace size={13} />
                    </button>
                    <button
                      class="icon-btn"
                      title="Vynechat z výsledků (nenahrazovat)"
                      aria-label={`Vynechat ${f.path}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setDismissed(new Set([...dismissed, f.path]));
                      }}
                    >
                      <X size={13} />
                    </button>
                  </span>
                )}
                <span class="count-badge">{fileMatchInfo(result!, f).expected}</span>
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
                      <Preview m={m} replace={showReplace} />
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
