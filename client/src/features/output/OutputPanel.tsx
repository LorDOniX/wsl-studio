import { useEffect, useRef, useState } from 'preact/hooks';
import { Copy, Trash2 } from 'lucide-preact';
import type { OutputEntry } from '@wsls/shared';
import { activeProjectId, notify } from '../../app/store';
import { projectOutput, runs, openRunLog } from '../run/run-store';
import { backendLogs, backendLogsError, loadBackendLogs } from './output-store';

const timeFmt = new Intl.DateTimeFormat('cs', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

const SOURCES: { id: OutputEntry['source']; label: string }[] = [
  { id: 'run', label: 'Úlohy' },
  { id: 'git', label: 'Git' },
  { id: 'agent', label: 'Agenti' },
  { id: 'tsc', label: 'TypeScript' },
  { id: 'replace', label: 'Nahrazení' },
];
const SOURCE_LABEL: Record<string, string> = Object.fromEntries(SOURCES.map((s) => [s.id, s.label]));

type View = 'project' | 'backend';

/**
 * Panel Výstup: události projektu (úlohy, Git, agenti, tsc) a log backendu – s časem, úrovní a zdrojem.
 * Úplný výstup procesů zůstává v jejich terminálech; nic z toho se neukládá na disk.
 */
export function OutputPanel() {
  const pid = activeProjectId.value;
  const [view, setView] = useState<View>('project');
  const [source, setSource] = useState<'all' | OutputEntry['source']>('all');
  const [problemsOnly, setProblemsOnly] = useState(false);
  // „Vymazat“ jen skryje dosavadní záznamy v tomto okně (server drží posledních 300 / 2000).
  const [clearedAt, setClearedAt] = useState<Record<string, number>>({});
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (view === 'backend') void loadBackendLogs();
  }, [view]);

  const clearKey = view === 'backend' ? 'backend' : (pid ?? '');
  const rows: { seq: number; ts: string; level: string; source: string; message: string; runId?: string }[] =
    view === 'backend'
      ? (backendLogs.value ?? []).map((e) => ({ ...e }))
      : projectOutput.value.filter((e) => source === 'all' || e.source === source).map((e) => ({ ...e, source: SOURCE_LABEL[e.source] ?? e.source }));
  const visible = rows.filter((e) => e.seq > (clearedAt[clearKey] ?? 0) && (!problemsOnly || e.level === 'warn' || e.level === 'error'));

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [visible.length, view]);

  const copy = async () => {
    const text = visible.map((e) => `${e.ts} ${e.level.toUpperCase()} [${e.source}] ${e.message}`).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      notify('info', `Zkopírováno ${visible.length} řádků.`, 2500);
    } catch {
      notify('error', 'Schránka není dostupná.');
    }
  };

  return (
    <div class="output-panel">
      <div class="output-toolbar">
        <div class="segmented" role="tablist" aria-label="Zdroj výstupu">
          <button role="tab" aria-selected={view === 'project'} class={view === 'project' ? 'active' : ''} onClick={() => setView('project')}>
            Projekt
          </button>
          <button role="tab" aria-selected={view === 'backend'} class={view === 'backend' ? 'active' : ''} onClick={() => setView('backend')}>
            Backend
          </button>
        </div>
        {view === 'project' && (
          <select
            class="input small-input output-source"
            value={source}
            onChange={(e) => setSource((e.target as HTMLSelectElement).value as typeof source)}
            aria-label="Filtr zdroje"
          >
            <option value="all">Všechny zdroje</option>
            {SOURCES.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        )}
        <label class="output-check small">
          <input type="checkbox" checked={problemsOnly} onChange={(e) => setProblemsOnly((e.target as HTMLInputElement).checked)} /> jen varování a chyby
        </label>
        <span class="muted small output-hint">
          {view === 'project' ? 'Úplný výstup procesu je v jeho terminálu.' : 'Log backendu v paměti (bez tokenů a prostředí).'}
        </span>
        <div class="topbar-spacer" />
        <button class="icon-btn" title="Kopírovat zobrazené" disabled={!visible.length} onClick={() => void copy()}>
          <Copy size={13} />
        </button>
        <button class="icon-btn" title="Vymazat" disabled={!visible.length} onClick={() => setClearedAt({ ...clearedAt, [clearKey]: rows.at(-1)?.seq ?? 0 })}>
          <Trash2 size={13} />
        </button>
      </div>
      <div class="output-list" ref={listRef} role="log" aria-live="polite" data-output-view={view}>
        {view === 'backend' && backendLogsError.value && <div class="field-error small">{backendLogsError.value}</div>}
        {visible.length === 0 && <div class="muted small output-empty">Zatím žádné události.</div>}
        {visible.map((e) => {
          const run = e.runId ? runs.value.find((r) => r.id === e.runId) : undefined;
          return (
            <div key={e.seq} class={`output-line ${e.level}`}>
              <span class="output-time">{timeFmt.format(new Date(e.ts))}</span>
              <span class="output-src">{e.source}</span>
              <span class="output-msg">{e.message}</span>
              {run && (
                <button class="link-btn small" onClick={() => openRunLog(run)}>
                  log
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
