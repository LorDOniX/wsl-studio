import { useEffect, useState } from 'preact/hooks';
import { CircleX, Play, RefreshCw, Square, TriangleAlert } from 'lucide-preact';
import type { TscDiagnostic, TscRun, TscMode } from '@wsls/shared';
import { activeProjectId, projects } from '../../app/store';
import { openFile, problems } from '../editor/editor-store';
import { ago, nowTick } from '../agents/agents-store';
import { activeTsc, cancelTsc, loadTsc, startTsc, tscError, tscStale } from './tsc-store';
import { activeTypings, loadTypings } from '../editor/typings-store';

const nf = new Intl.NumberFormat('cs');

function Severity({ s }: { s: 'error' | 'warning' | 'info' }) {
  return (
    <>
      {s === 'error' ? <CircleX size={14} class="error-text" /> : <TriangleAlert size={14} class="warn-text" />}
      <span class="sr-only">{s === 'error' ? 'Chyba' : s === 'warning' ? 'Varování' : 'Informace'}</span>
    </>
  );
}

function runSummary(run: TscRun): string {
  if (run.state === 'running') return 'Kontroluji…';
  if (run.state === 'cancelled') return 'Zrušeno.';
  if (run.state === 'failed') return 'Kontrola selhala.';
  const errors = run.diagnostics.filter((d) => d.severity === 'error').length;
  const warns = run.diagnostics.length - errors;
  if (!run.diagnostics.length) return 'Bez chyb.';
  return `${nf.format(errors)} ${errors === 1 ? 'chyba' : errors >= 2 && errors <= 4 ? 'chyby' : 'chyb'}${warns ? `, ${nf.format(warns)} varování` : ''}`;
}

function TscSection({ pid }: { pid: string }) {
  const info = activeTsc.value;
  const [choice, setChoice] = useState('default');
  useEffect(() => {
    void loadTsc(pid);
    setChoice('default');
  }, [pid]);
  const err = tscError.value[pid];
  if (err) return <div class="field-error small problems-note">{err}</div>;
  if (!info) return <div class="muted small problems-note">Zjišťuji TypeScript projektu…</div>;
  const run = info.run;
  const running = run?.state === 'running';
  const now = nowTick.value;
  const usable = Boolean(info.typescript) && info.configs.length > 0;
  // volba: 'default' | 'p:<tsconfig>' (tsc --noEmit -p) | 'b:<tsconfig>' (build režim)
  const chosenMode: TscMode = choice === 'default' ? info.defaultMode : choice.startsWith('b:') ? 'build' : 'project';
  const configs = choice === 'default' ? undefined : [choice.slice(2)];
  const modeLabel = (m: TscMode) => (m === 'build' ? 'tsc -b' : 'tsc -p');
  const options = info.configs.flatMap((c) => [
    { value: `p:${c}`, label: `${c} (tsc -p)` },
    ...(info.buildConfigs.includes(c) ? [{ value: `b:${c}`, label: `${c} (tsc -b, s referencemi)` }] : []),
  ]);
  const others = options.filter(
    (o) => !(info.defaultConfigs.length === 1 && o.value === `${info.defaultMode === 'build' ? 'b' : 'p'}:${info.defaultConfigs[0]}`),
  );
  const sorted = run ? [...run.diagnostics].sort(byLocation) : [];

  return (
    <div class="tsc-section" data-tsc-state={run?.state ?? 'none'}>
      <div class="problems-toolbar">
        {running ? (
          <button class="btn btn-small" onClick={() => void cancelTsc(pid)} title="Ukončit běžící tsc">
            <Square size={12} /> Zastavit
          </button>
        ) : (
          <button
            class="btn btn-small"
            disabled={!usable}
            onClick={() => void startTsc(pid, configs, chosenMode)}
            title={
              !info.typescript
                ? 'Projekt nemá TypeScript v node_modules (npm install)'
                : !info.configs.length
                  ? 'Projekt nemá tsconfig.json'
                  : chosenMode === 'build'
                    ? 'Spustit kontrolu jako tsc -b (reference v pořadí závislostí, výstupy jen v paměti – na disk se nic nezapíše)'
                    : 'Spustit tsc --noEmit -p'
            }
          >
            <Play size={12} /> Kontrola TypeScriptu
          </button>
        )}
        {usable && (
          <select
            class="input small-input tsc-config"
            value={choice}
            disabled={running}
            onChange={(e) => setChoice((e.target as HTMLSelectElement).value)}
            aria-label="tsconfig"
          >
            <option value="default">
              {info.defaultConfigs.join(' + ')} ({modeLabel(info.defaultMode)})
            </option>
            {others.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        )}
        <span class="muted small tsc-status">
          {!info.typescript && 'TypeScript není v node_modules projektu – kontrola typů není k dispozici.'}
          {info.typescript && !info.configs.length && 'Projekt nemá tsconfig.json.'}
          {run && (
            <>
              <b class={run.state === 'failed' ? 'error-text' : run.state === 'errors' ? 'warn-text' : ''}>{runSummary(run)}</b>
              {run.finishedAt && ` · ${ago(run.finishedAt, now)}`}
              {run.version && ` · TypeScript ${run.version}`}
              {` · ${modeLabel(run.mode)}`}
            </>
          )}
          {!run &&
            usable &&
            (chosenMode === 'build'
              ? `Jako tsc -b s TypeScriptem ${info.typescript} z projektu (výstupy jen v paměti) – spouští se jen na pokyn.`
              : `tsc --noEmit s TypeScriptem ${info.typescript} z projektu – spouští se jen na pokyn.`)}
        </span>
      </div>
      {run && !running && tscStale.value[pid] && <div class="warn-text small problems-note">Soubory se od kontroly změnily – výsledek může být zastaralý.</div>}
      {run?.state === 'failed' && run.message && <pre class="tsc-failure">{run.message}</pre>}
      {run?.truncated && <div class="warn-text small problems-note">Zobrazeno prvních 5 000 diagnostik.</div>}
      {sorted.length > 0 && (
        <ul class="problem-list" aria-label="Diagnostika tsc">
          {sorted.map((d, i) => (
            <TscItem key={i} pid={pid} d={d} />
          ))}
        </ul>
      )}
    </div>
  );
}

function byLocation(a: TscDiagnostic, b: TscDiagnostic): number {
  return (a.file ?? '').localeCompare(b.file ?? '') || a.line - b.line || a.col - b.col;
}

function TscItem({ pid, d }: { pid: string; d: TscDiagnostic }) {
  const first = d.message.split('\n')[0];
  const loc = d.file ? `${d.file}:${d.line}:${d.col}` : '';
  const canOpen = d.path !== null;
  return (
    <li
      class={`problem-item${canOpen ? '' : ' no-open'}`}
      data-problem-source="tsc"
      onClick={() => canOpen && void openFile(pid, d.path!, { reveal: { line: d.line, col: d.col } })}
      title={`${d.code}: ${d.message}${loc ? `\n${loc}` : ''}${d.file && !canOpen ? '\n(soubor mimo projekt)' : ''}`}
    >
      <Severity s={d.severity} />
      <span class="problem-msg">{first}</span>
      <span class="muted small problem-code">{d.code}</span>
      {loc && <span class="muted small">{loc}</span>}
    </li>
  );
}

const size = (b: number) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} kB` : `${(b / 1024 / 1024).toFixed(1).replace('.', ',')} MB`);

/** Stav typů z node_modules pro IntelliSense (načítají se po otevření TS/JS souboru). */
function TypingsStatus({ pid }: { pid: string }) {
  const t = activeTypings.value;
  const d = t?.data;
  return (
    <div class="muted small problems-note typings-status" data-typings-state={t?.state ?? 'none'}>
      {!t && 'Typy z node_modules a volby z tsconfigu se načtou po otevření TS/JS souboru.'}
      {t?.state === 'loading' && 'Načítám typy z node_modules…'}
      {t?.state === 'error' && <span class="field-error">Typy z node_modules se nepodařilo načíst: {t.error}</span>}
      {d && t?.state !== 'loading' && (
        <span
          title={
            d.skipped.length
              ? `Přeskočeno:\n${d.skipped
                  .slice(0, 30)
                  .map((x) => `${x.name}: ${x.reason}`)
                  .join('\n')}`
              : undefined
          }
        >
          IntelliSense: typy z {d.packages.length} {d.packages.length === 1 ? 'balíčku' : 'balíčků'} ({size(d.totalBytes)})
          {d.tsconfig ? `, volby z ${d.tsconfig}${d.optionsSource === 'raw' ? ' (bez extends – projekt nemá TypeScript)' : ''}` : ', bez tsconfigu'}
          {d.truncated && <span class="warn-text"> – zkráceno limitem</span>}
          {d.skipped.length > 0 && ` · přeskočeno ${d.skipped.length}`}
        </span>
      )}
      {t && t.state !== 'loading' && (
        <button class="link-btn small" title="Znovu načíst typy (např. po npm install)" onClick={() => void loadTypings(pid)}>
          <RefreshCw size={11} /> Načíst znovu
        </button>
      )}
    </div>
  );
}

export function ProblemsPanel() {
  const pid = activeProjectId.value;
  const list = problems.value.filter((p) => p.projectId === pid);
  const others = problems.value.length - list.length;
  const projectName = (id: string) => projects.value.find((p) => p.id === id)?.name ?? id;
  if (!pid) return <div class="placeholder small">Nejdřív vyber projekt.</div>;
  return (
    <div class="problems">
      <div class="problems-scroll">
        <div class="section-title">TypeScript (tsc)</div>
        <TscSection pid={pid} />
        <div class="section-title">Otevřené soubory (editor)</div>
        <div class="muted small problems-note">
          Diagnostika Monaca pro <b>otevřené soubory</b> (bez LSP – jen soubor a načtené typy, ne celý projekt).
          {others > 0 && ` Další ${others} problémů je v jiných projektech.`}
        </div>
        <TypingsStatus pid={pid} />
        {list.length === 0 ? (
          <div class="muted small problems-note">V otevřených souborech nejsou žádné problémy.</div>
        ) : (
          <ul class="problem-list" aria-label="Diagnostika editoru">
            {list.map((p, i) => (
              <li
                key={i}
                class="problem-item"
                data-problem-source="monaco"
                onClick={() => void openFile(p.projectId, p.path, { reveal: { line: p.line, col: p.col } })}
                title={`${projectName(p.projectId)}: ${p.path}:${p.line}:${p.col}`}
              >
                <Severity s={p.severity} />
                <span class="problem-msg">{p.message}</span>
                <span class="muted small">
                  {p.path}:{p.line}:{p.col}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
