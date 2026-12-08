import { signal } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { FileSearchResult } from '@wsls/shared';
import { api, errorMessage } from '../../services/api';
import { activeProject, health } from '../../app/store';
import { openFile } from '../editor/editor-store';
import { FileIcon } from '../explorer/file-icons';
import { ContentSearch } from './ContentSearch';
import { searchMode } from './content-search-store';

/** Požadavek na fokus vyhledávacího pole (Ctrl+P). */
export const searchFocusTick = signal(0);

function Highlighted({ text, matches }: { text: string; matches: number[] }) {
  const set = new Set(matches);
  const parts: preact.JSX.Element[] = [];
  let buf = '';
  let inMatch = false;
  const flush = (key: number) => {
    if (!buf) return;
    parts.push(inMatch ? <mark key={key}>{buf}</mark> : <span key={key}>{buf}</span>);
    buf = '';
  };
  for (let i = 0; i < text.length; i++) {
    const m = set.has(i);
    if (m !== inMatch) {
      flush(i);
      inMatch = m;
    }
    buf += text[i];
  }
  flush(text.length);
  return <>{parts}</>;
}

export function SearchView() {
  const project = activeProject.value;
  const [q, setQ] = useState('');
  const [results, setResults] = useState<FileSearchResult[]>([]);
  const [info, setInfo] = useState<{ source: string; truncated: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const reqSeq = useRef(0);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [searchFocusTick.value, searchMode.value]);

  useEffect(() => {
    setResults([]);
    setInfo(null);
    setError(null);
    setSel(0);
    const query = q.trim();
    if (!project || !query) return;
    const seq = ++reqSeq.current;
    const t = window.setTimeout(() => {
      api<{ results: FileSearchResult[]; source: string; truncated: boolean }>('GET', `/api/projects/${project.id}/search/files?q=${encodeURIComponent(query)}`)
        .then((r) => {
          if (seq !== reqSeq.current) return;
          setResults(r.results);
          setInfo({ source: r.source, truncated: r.truncated });
        })
        .catch((err) => seq === reqSeq.current && setError(errorMessage(err)));
    }, 150);
    return () => clearTimeout(t);
  }, [q, project?.id]);

  if (!project) return <div class="placeholder small">Nejdřív vyber projekt.</div>;

  const mode = searchMode.value;
  const header = (
    <div class="pane-header search-header">
      <span>Hledání</span>
      <div class="segmented" role="tablist" aria-label="Režim hledání">
        <button
          role="tab"
          aria-selected={mode === 'files'}
          class={mode === 'files' ? 'active' : ''}
          onClick={() => (searchMode.value = 'files')}
          title="Názvy souborů (Ctrl+P)"
        >
          Soubory
        </button>
        <button
          role="tab"
          aria-selected={mode === 'content'}
          class={mode === 'content' ? 'active' : ''}
          onClick={() => (searchMode.value = 'content')}
          title="Obsah souborů (Ctrl+Shift+F)"
        >
          V obsahu
        </button>
      </div>
    </div>
  );
  if (mode === 'content') {
    return (
      <div class="search-view">
        {header}
        <ContentSearch projectId={project.id} focusTick={searchFocusTick.value} />
      </div>
    );
  }

  const open = (r: FileSearchResult | undefined) => {
    if (r) void openFile(project.id, r.path);
  };

  return (
    <div class="search-view">
      {header}
      <div class="search-box">
        <input
          ref={inputRef}
          class="input"
          placeholder="Název souboru (Ctrl+P)…"
          value={q}
          onInput={(e) => setQ((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              setSel((s) => Math.min(results.length - 1, s + 1));
              e.preventDefault();
            } else if (e.key === 'ArrowUp') {
              setSel((s) => Math.max(0, s - 1));
              e.preventDefault();
            } else if (e.key === 'Enter') open(results[sel]);
          }}
        />
        {health.value && !health.value.tools.rg.available && (
          <div class="muted small">ripgrep není nainstalován – hledá se pomalejším průchodem (bez .gitignore).</div>
        )}
      </div>
      <ul class="search-results">
        {error && <li class="field-error small">{error}</li>}
        {q.trim() && info && !results.length && <li class="empty">Nic nenalezeno.</li>}
        {results.map((r, i) => {
          const slash = r.path.lastIndexOf('/');
          const name = r.path.slice(slash + 1);
          const dir = slash >= 0 ? r.path.slice(0, slash) : '';
          return (
            <li key={r.path} class={`search-item${i === sel ? ' selected' : ''}`} onClick={() => open(r)} onMouseEnter={() => setSel(i)} title={r.path}>
              <FileIcon name={name} />
              <span class="search-name">
                <Highlighted text={name} matches={r.matches.filter((m) => m > slash).map((m) => m - slash - 1)} />
              </span>
              <span class="search-dir">
                <Highlighted text={dir} matches={r.matches.filter((m) => m < slash)} />
              </span>
            </li>
          );
        })}
        {info?.truncated && <li class="muted small">Zobrazeno prvních 200 výsledků – upřesni dotaz.</li>}
      </ul>
    </div>
  );
}
