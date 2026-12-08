import { useEffect, useRef, useState } from 'preact/hooks';
import { ChevronDown, Play, Square, RotateCw, TerminalSquare, X, Plus, Pencil, Trash2, Settings2 } from 'lucide-preact';
import type { RunConfig, RunInfo } from '@wsls/shared';
import { RUN_DEFAULTS } from '@wsls/shared';
import { activeProject, setLayout } from '../../app/store';
import { Modal } from '../../components/Dialog';
import {
  deleteConfig,
  isActive,
  openRunLog,
  projectConfigs,
  projectRuns,
  projectScripts,
  removeRun,
  saveConfig,
  selectedConfig,
  startRun,
  stopRun,
  usePortForPreview,
} from './run-store';

/* ---------------- stav úlohy ---------------- */

export function runStateLabel(r: RunInfo): { text: string; cls: string } {
  switch (r.state) {
    case 'starting':
      return { text: 'spouští se', cls: 'warn' };
    case 'running':
      if (!r.previewPort) return { text: 'běží', cls: 'ok' };
      if (r.ready) return { text: 'připraveno', cls: 'ok' };
      return r.readyTimedOut ? { text: `běží, port ${r.previewPort} neodpovídá`, cls: 'warn' } : { text: `běží, čeká na port ${r.previewPort}…`, cls: 'warn' };
    case 'stopping':
      return { text: 'zastavuje se', cls: 'warn' };
    case 'stopped':
      return { text: r.exitCode !== null && r.exitCode !== 0 && !r.stopMethod ? `skončilo (${r.exitCode})` : 'zastaveno', cls: 'idle' };
    case 'failed':
      return { text: r.exitSignal ? `selhalo (${r.exitSignal})` : `selhalo (kód ${r.exitCode ?? '?'})`, cls: 'dead' };
  }
}

/* ---------------- horní lišta ---------------- */

export function RunControls() {
  const project = activeProject.value;
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  const configs = projectConfigs.value;
  const runs = projectRuns.value;
  const scripts = project ? projectScripts.value[project.id] : undefined;
  const scriptList = scripts && 'scripts' in scripts ? scripts.scripts : [];
  const selId = project ? selectedConfig.value[project.id] : undefined;
  const selected = configs.find((c) => c.id === selId) ?? configs[0] ?? null;
  const selectedRun = selected ? [...runs].reverse().find((r) => r.configId === selected.id) : undefined;
  const activeRun = selectedRun && isActive(selectedRun) ? selectedRun : runs.find(isActive);
  const unconfigured = scriptList.filter((s) => !configs.some((c) => c.script === s.name && c.args.length === 0));

  const primary = () => {
    if (!project) return;
    if (selected) void startRun(project.id, { configId: selected.id });
    else setOpen(true);
  };

  return (
    <div class="run-group" ref={ref}>
      <div class="split-btn">
        <button
          class="btn run-btn"
          disabled={!project}
          onClick={primary}
          title={selected ? `Spustit „${selected.name}“ (${selected.script})` : 'Vybrat skript ke spuštění'}
        >
          <Play size={14} class={selectedRun && isActive(selectedRun) ? 'ok-text' : ''} />
          <span class="run-btn-label">{selected ? selected.name : 'Spustit'}</span>
        </button>
        <button class="btn icon-only" disabled={!project} aria-label="Výběr úlohy" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ChevronDown size={14} />
        </button>
      </div>
      <button
        class="btn icon-only"
        disabled={!activeRun || activeRun.state === 'stopping'}
        aria-label="Zastavit"
        title={activeRun ? `Zastavit „${activeRun.name}“` : 'Žádná běžící úloha'}
        onClick={() => activeRun && void stopRun(activeRun)}
      >
        <Square size={13} />
      </button>
      {open && project && (
        <div class="dropdown run-dropdown" role="menu">
          {configs.length > 0 && <div class="dropdown-head">Konfigurace</div>}
          {configs.map((c) => {
            const r = [...runs].reverse().find((x) => x.configId === c.id);
            const st = r ? runStateLabel(r) : null;
            return (
              <div
                key={c.id}
                role="menuitem"
                class={`dropdown-item${c.id === selected?.id ? ' active' : ''}`}
                onClick={() => {
                  setOpen(false);
                  selectedConfig.value = { ...selectedConfig.value, [project.id]: c.id };
                  void startRun(project.id, { configId: c.id });
                }}
              >
                <span class={`state-dot ${st?.cls ?? 'idle'}`}>{r && isActive(r) ? '●' : '○'}</span>
                <span class="dropdown-label">
                  {c.name}
                  <span class="dropdown-sub">
                    {c.script}
                    {c.args.length ? ` ${c.args.join(' ')}` : ''}
                    {c.previewPort ? ` · náhled :${c.previewPort}` : ''}
                    {st ? ` · ${st.text}` : ''}
                  </span>
                </span>
              </div>
            );
          })}
          {unconfigured.length > 0 && <div class="dropdown-head">Skripty z package.json</div>}
          {unconfigured.map((s) => (
            <div
              key={s.name}
              role="menuitem"
              class="dropdown-item"
              title={s.command}
              onClick={() => {
                setOpen(false);
                void startRun(project.id, { script: s.name });
              }}
            >
              <span class="state-dot idle">▷</span>
              <span class="dropdown-label">
                {s.name}
                <span class="dropdown-sub">{s.command}</span>
              </span>
            </div>
          ))}
          {scripts && 'scripts' in scripts && !scripts.hasPackageJson && <div class="dropdown-empty">Projekt nemá package.json.</div>}
          {scripts && 'loadError' in scripts && <div class="dropdown-empty error-text">{scripts.loadError}</div>}
          <div class="dropdown-sep" />
          <div
            role="menuitem"
            class="dropdown-item"
            onClick={() => {
              setOpen(false);
              setLayout({ activeView: 'run', sidebarVisible: true });
            }}
          >
            <span class="state-dot idle">
              <Settings2 size={13} />
            </span>
            <span class="dropdown-label">Spravovat úlohy a konfigurace…</span>
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------------- postranní panel „Spouštění a úlohy“ ---------------- */

export function RunView() {
  const project = activeProject.value;
  const [editing, setEditing] = useState<{ config: RunConfig | null; script?: string } | null>(null);
  if (!project) return <div class="placeholder small">Nejdřív vyber projekt.</div>;
  const runs = projectRuns.value;
  const configs = projectConfigs.value;
  const scripts = projectScripts.value[project.id];

  return (
    <div class="run-view">
      <div class="pane-header">
        <span>Spouštění a úlohy</span>
        <div class="pane-actions">
          <button class="icon-btn" title="Nová konfigurace" onClick={() => setEditing({ config: null })}>
            <Plus size={15} />
          </button>
        </div>
      </div>
      <div class="run-scroll">
        <div class="section-title">Úlohy</div>
        {runs.length === 0 && <div class="muted small run-note">Žádná úloha neběží. Spusť skript nebo konfiguraci níže.</div>}
        {[...runs].reverse().map((r) => (
          <RunItem key={r.id} run={r} />
        ))}

        <div class="section-title">Konfigurace</div>
        {configs.length === 0 && <div class="muted small run-note">Konfigurace určuje skript, argumenty a port náhledu. Vytvoří se i spuštěním skriptu.</div>}
        {configs.map((c) => (
          <div key={c.id} class="run-item">
            <div class="run-main">
              <div class="run-name">{c.name}</div>
              <div class="run-sub" title={[c.script, ...c.args].join(' ')}>
                {c.script}
                {c.args.length ? ` ${c.args.join(' ')}` : ''}
                {c.previewPort ? ` · náhled http://localhost:${c.previewPort}${c.previewPath}` : ' · bez náhledu'}
              </div>
            </div>
            <div class="run-actions">
              <button class="icon-btn" title="Spustit" onClick={() => void startRun(project.id, { configId: c.id })}>
                <Play size={14} />
              </button>
              <button class="icon-btn" title="Upravit" onClick={() => setEditing({ config: c })}>
                <Pencil size={13} />
              </button>
              <button class="icon-btn danger" title="Smazat" onClick={() => void deleteConfig(c)}>
                <Trash2 size={13} />
              </button>
            </div>
          </div>
        ))}

        <div class="section-title">
          Skripty z package.json
          {scripts && 'packageManager' in scripts && scripts.hasPackageJson && (
            <span
              class="muted small"
              title={
                scripts.packageManagerSource === 'lockfile'
                  ? 'podle lockfile'
                  : scripts.packageManagerSource === 'packageManager-field'
                    ? 'podle pole packageManager v package.json'
                    : 'výchozí (žádný lockfile)'
              }
            >
              {' '}
              · {scripts.packageManager}
            </span>
          )}
        </div>
        {!scripts && <div class="muted small run-note">Načítám…</div>}
        {scripts && 'loadError' in scripts && <div class="error-text small run-note">{scripts.loadError}</div>}
        {scripts && 'scripts' in scripts && (
          <>
            {scripts.error && <div class="error-text small run-note">{scripts.error}</div>}
            {!scripts.hasPackageJson && <div class="muted small run-note">Projekt nemá package.json.</div>}
            {scripts.hasPackageJson && scripts.scripts.length === 0 && !scripts.error && (
              <div class="muted small run-note">package.json nemá žádné skripty.</div>
            )}
            {scripts.scripts.map((s) => (
              <div key={s.name} class="run-item">
                <div class="run-main">
                  <div class="run-name">{s.name}</div>
                  <div class="run-sub mono" title={s.command}>
                    {s.command}
                  </div>
                </div>
                <div class="run-actions">
                  <button class="icon-btn" title={`Spustit ${scripts.packageManager} run ${s.name}`} onClick={() => void startRun(project.id, { script: s.name })}>
                    <Play size={14} />
                  </button>
                  <button class="icon-btn" title="Vytvořit konfiguraci (port náhledu, argumenty)" onClick={() => setEditing({ config: null, script: s.name })}>
                    <Plus size={14} />
                  </button>
                </div>
              </div>
            ))}
          </>
        )}
      </div>
      {editing && (
        <ConfigDialog
          projectId={project.id}
          config={editing.config}
          script={editing.script}
          scripts={scripts && 'scripts' in scripts ? scripts.scripts.map((s) => s.name) : []}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

function RunItem({ run: r }: { run: RunInfo }) {
  const st = runStateLabel(r);
  const active = isActive(r);
  const detectedPort = r.detectedUrl ? Number(new URL(r.detectedUrl).port) : null;
  return (
    <div class={`run-item run-${r.state}`} data-run={r.id}>
      <span class={`state-dot ${st.cls}`}>{active ? '●' : r.state === 'failed' ? '✕' : '○'}</span>
      <div class="run-main">
        <div class="run-name">{r.name}</div>
        <div class="run-sub" title={r.command.join(' ')}>
          <span class={`run-state ${st.cls}`}>{st.text}</span>
          {r.previewPort ? ` · :${r.previewPort}` : ''}
        </div>
        {r.detectedUrl && detectedPort !== r.previewPort && active && (
          <div class="run-hint">
            Proces hlásí <span class="mono">{r.detectedUrl}</span>
            <button class="btn btn-small" onClick={() => void usePortForPreview(r)}>
              Použít pro náhled
            </button>
          </div>
        )}
      </div>
      <div class="run-actions">
        <button class="icon-btn" title="Log (terminál úlohy)" onClick={() => openRunLog(r)}>
          <TerminalSquare size={14} />
        </button>
        {active ? (
          <>
            <button class="icon-btn" title="Restartovat" onClick={() => void startRun(r.projectId, { configId: r.configId }, { restart: true })}>
              <RotateCw size={13} />
            </button>
            <button class="icon-btn" title="Zastavit" disabled={r.state === 'stopping'} onClick={() => void stopRun(r)}>
              <Square size={13} />
            </button>
          </>
        ) : (
          <>
            <button class="icon-btn" title="Spustit znovu" onClick={() => void startRun(r.projectId, { configId: r.configId })}>
              <Play size={14} />
            </button>
            <button class="icon-btn" title="Zavřít (ukončí i terminál s logem)" onClick={() => void removeRun(r)}>
              <X size={14} />
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/* ---------------- dialog konfigurace ---------------- */

/** Rozdělí argumenty podle mezer; uvozovky "…" / '…' drží mezery pohromadě. Shell se nepoužívá. */
export function splitArgs(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const m of text.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3] ?? '');
  return out.filter((a) => a.length > 0);
}
const joinArgs = (args: string[]) => args.map((a) => (/\s/.test(a) ? (a.includes('"') ? `'${a}'` : `"${a}"`) : a)).join(' ');

function ConfigDialog(props: { projectId: string; config: RunConfig | null; script?: string; scripts: string[]; onClose: () => void }) {
  const c = props.config;
  const [name, setName] = useState(c?.name ?? props.script ?? '');
  const [script, setScript] = useState(c?.script ?? props.script ?? props.scripts[0] ?? '');
  const [args, setArgs] = useState(c ? joinArgs(c.args) : '');
  const [port, setPort] = useState(c?.previewPort ? String(c.previewPort) : '');
  const [path, setPath] = useState(c?.previewPath ?? RUN_DEFAULTS.previewPath);
  const [timeout, setTimeoutS] = useState(String(Math.round((c?.readyTimeoutMs ?? RUN_DEFAULTS.readyTimeoutMs) / 1000)));
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: Event) => {
    e.preventDefault();
    const p = port.trim() ? Number(port) : null;
    if (!name.trim()) return setError('Zadej název.');
    if (!script) return setError('Vyber skript.');
    if (p !== null && (!Number.isInteger(p) || p < 1024 || p > 65535)) return setError('Port musí být číslo 1024–65535.');
    if (!/^\/[^\s#]*$/.test(path)) return setError('Cesta musí začínat „/“ a nesmí obsahovat mezery ani „#“.');
    const t = Number(timeout);
    if (!Number.isFinite(t) || t < 1 || t > 600) return setError('Čekání na port: 1–600 s.');
    const saved = await saveConfig(props.projectId, c?.id ?? null, {
      name: name.trim(),
      script,
      args: splitArgs(args),
      previewPort: p,
      previewPath: path,
      readyTimeoutMs: Math.round(t * 1000),
    });
    if (saved) {
      if (!c) selectedConfig.value = { ...selectedConfig.value, [props.projectId]: saved.id };
      props.onClose();
    }
  };

  const scriptOptions = script && !props.scripts.includes(script) ? [script, ...props.scripts] : props.scripts;
  return (
    <Modal title={c ? 'Upravit konfiguraci' : 'Nová konfigurace'} onClose={props.onClose}>
      <form onSubmit={submit} class="config-form">
        <div class="modal-body">
          <label class="form-field">
            <span>Název</span>
            <input class="input" value={name} maxLength={100} onInput={(e) => setName((e.target as HTMLInputElement).value)} autoFocus />
          </label>
          <label class="form-field">
            <span>Skript</span>
            <select class="input" value={script} onChange={(e) => setScript((e.target as HTMLSelectElement).value)}>
              {scriptOptions.length === 0 && <option value="">(package.json nemá skripty)</option>}
              {scriptOptions.map((s) => (
                <option key={s} value={s}>
                  {s}
                  {!props.scripts.includes(s) ? ' (v package.json chybí)' : ''}
                </option>
              ))}
            </select>
          </label>
          <label class="form-field">
            <span>Argumenty</span>
            <input class="input mono" value={args} placeholder="např. --port 5174 --strictPort" onInput={(e) => setArgs((e.target as HTMLInputElement).value)} />
            <small class="muted">Předají se skriptu za „--“ bez interpretace shellem.</small>
          </label>
          <div class="form-row">
            <label class="form-field">
              <span>Port náhledu</span>
              <input class="input" inputMode="numeric" value={port} placeholder="bez náhledu" onInput={(e) => setPort((e.target as HTMLInputElement).value)} />
            </label>
            <label class="form-field">
              <span>Cesta</span>
              <input class="input mono" value={path} onInput={(e) => setPath((e.target as HTMLInputElement).value)} />
            </label>
            <label class="form-field narrow">
              <span>Čekat (s)</span>
              <input class="input" inputMode="numeric" value={timeout} onInput={(e) => setTimeoutS((e.target as HTMLInputElement).value)} />
            </label>
          </div>
          <small class="muted">
            Port je zdrojem pravdy pro náhled. Pro Vite doporučeno <span class="mono">--port N --strictPort</span>, aby server při obsazeném
            portu tiše nepřešel na jiný.
          </small>
          {error && <div class="field-error">{error}</div>}
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" onClick={props.onClose}>
            Zrušit
          </button>
          <button type="submit" class="btn btn-primary">
            Uložit
          </button>
        </div>
      </form>
    </Modal>
  );
}

