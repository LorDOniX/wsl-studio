import { useEffect, useRef, useState } from 'preact/hooks';
import { Trash2 } from 'lucide-preact';
import { activeProjectId } from '../../app/store';
import { projectOutput, runs, openRunLog } from '../run/run-store';

const timeFmt = new Intl.DateTimeFormat('cs', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** Panel Výstup: události životního cyklu úloh (spuštění, připravenost, konec, varování portu). */
export function OutputPanel() {
  const pid = activeProjectId.value;
  // „Vymazat“ jen skryje dosavadní záznamy v tomto okně (server drží posledních 300).
  const [clearedAt, setClearedAt] = useState<Record<string, number>>({});
  const entries = projectOutput.value.filter((e) => e.seq > (pid ? (clearedAt[pid] ?? 0) : 0));
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries.length]);

  return (
    <div class="output-panel">
      <div class="output-toolbar">
        <span class="muted small">Události úloh tohoto projektu. Úplný výstup procesu je v terminálu úlohy.</span>
        <div class="topbar-spacer" />
        <button
          class="icon-btn"
          title="Vymazat"
          disabled={!entries.length}
          onClick={() => pid && setClearedAt({ ...clearedAt, [pid]: projectOutput.value.at(-1)?.seq ?? 0 })}
        >
          <Trash2 size={13} />
        </button>
      </div>
      <div class="output-list" ref={listRef} role="log" aria-live="polite">
        {entries.length === 0 && <div class="muted small output-empty">Zatím žádné události.</div>}
        {entries.map((e) => {
          const run = e.runId ? runs.value.find((r) => r.id === e.runId) : undefined;
          return (
            <div key={e.seq} class={`output-line ${e.level}`}>
              <span class="output-time">{timeFmt.format(new Date(e.ts))}</span>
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
