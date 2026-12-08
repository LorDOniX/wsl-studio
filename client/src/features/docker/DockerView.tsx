import { useState } from 'preact/hooks';
import { ArrowLeft, ChevronDown, ChevronRight, Copy, RefreshCw, Square } from 'lucide-preact';
import type { DockerContainer, DockerContainerDetail, DockerPort } from '@wsls/shared';
import { notify } from '../../app/store';
import {
  closeContainer,
  containerDetail,
  dockerError,
  dockerLoading,
  dockerOverview,
  loadDetail,
  openContainer,
  refreshDocker,
  selectedContainer,
  stopContainer,
  stopping,
} from './docker-store';

const fmtTime = (iso: string | null) => {
  if (!iso) return '–';
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? iso : t.toLocaleString('cs-CZ', { dateStyle: 'short', timeStyle: 'medium' });
};

const copy = (text: string, what: string) =>
  void navigator.clipboard
    ?.writeText(text)
    .then(() => notify('info', `${what} zkopírováno.`, 2000))
    .catch(() => undefined);

/** Publikované porty jako odkazy na localhost (Docker Desktop je publikuje i do Windows). */
function PortList({ ports, max }: { ports: DockerPort[]; max?: number }) {
  const published = ports.filter((p) => p.hostPort !== null);
  const shown = max ? published.slice(0, max) : published;
  if (!published.length) return null;
  return (
    <span class="docker-ports">
      {shown.map((p) =>
        p.protocol === 'tcp' ? (
          <a
            key={`${p.hostPort}-${p.containerPort}`}
            class="docker-port"
            href={`http://localhost:${p.hostPort}/`}
            target="_blank"
            rel="noopener noreferrer"
            title={`Otevřít http://localhost:${p.hostPort}/ (${p.hostIp ?? '*'}:${p.hostPort} → kontejner ${p.containerPort}/${p.protocol})`}
            onClick={(e) => e.stopPropagation()}
          >
            :{p.hostPort}→{p.containerPort}
          </a>
        ) : (
          <span key={`${p.hostPort}-${p.containerPort}`} class="docker-port" title={`${p.hostPort} → ${p.containerPort}/${p.protocol}`}>
            :{p.hostPort}→{p.containerPort}/{p.protocol}
          </span>
        ),
      )}
      {published.length > shown.length && <span class="muted">+{published.length - shown.length}</span>}
    </span>
  );
}

function stateClass(c: { state: string; status: string }): string {
  if (/unhealthy/i.test(c.status)) return 'bad';
  if (c.state === 'running') return /starting/i.test(c.status) ? 'warn' : 'ok';
  if (c.state === 'restarting' || c.state === 'paused') return 'warn';
  return 'off';
}

/** Postranní panel Docker: stav démona, běžící kontejnery (podle compose projektu), detail se zastavením. */
export function DockerView() {
  const o = dockerOverview.value;
  const sel = selectedContainer.value;

  const header = (
    <div class="pane-header">
      <span>Docker{o?.state === 'ok' && <span class="muted small"> · {o.containers.length}</span>}</span>
      <div class="pane-actions">
        <button
          class="icon-btn"
          title="Obnovit stav Dockeru"
          onClick={() => {
            void refreshDocker(true);
            if (sel) void loadDetail(sel);
          }}
        >
          <RefreshCw size={14} class={dockerLoading.value ? 'spin' : ''} />
        </button>
      </div>
    </div>
  );

  let body;
  if (!o && dockerError.value) body = <div class="field-error small docker-note">{dockerError.value}</div>;
  else if (!o) body = <div class="placeholder small">Zjišťuji stav Dockeru…</div>;
  else if (o.state !== 'ok') {
    body = (
      <div class="docker-note small" data-docker-state={o.state}>
        <div class="docker-daemon">
          <span class={`docker-dot ${o.state === 'down' ? 'off' : 'bad'}`} />
          <b>
            {o.state === 'down'
              ? 'Docker neběží'
              : o.state === 'missing'
                ? 'Docker není dostupný'
                : o.state === 'permission'
                  ? 'Chybí oprávnění'
                  : 'Chyba Dockeru'}
          </b>
        </div>
        <p>{o.message}</p>
        <p class="muted">Stav se ověřuje každých 5 s, dokud je panel otevřený.</p>
      </div>
    );
  } else if (sel) body = <ContainerDetail id={sel} list={o.containers} />;
  else body = <ContainerList containers={o.containers} />;

  return (
    <div class="docker-view">
      {header}
      {o?.state === 'ok' && !sel && (
        <div class="docker-daemon small" data-docker-state="ok" title={o.context ? `kontext ${o.context}` : undefined}>
          <span class="docker-dot ok" /> Běží{o.platform ? ` · ${o.platform}` : ''}
          {o.serverVersion ? ` · engine ${o.serverVersion}` : ''}
        </div>
      )}
      {dockerError.value && o && <div class="field-error small docker-note">Obnovení selhalo: {dockerError.value}</div>}
      <div class="docker-scroll">{body}</div>
    </div>
  );
}

function ContainerList({ containers }: { containers: DockerContainer[] }) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  if (!containers.length) return <div class="muted small docker-note">Žádný běžící kontejner.</div>;
  const groups = new Map<string, DockerContainer[]>();
  for (const c of containers) {
    const g = c.compose?.project ?? '';
    groups.set(g, [...(groups.get(g) ?? []), c]);
  }
  return (
    <div class="docker-list" role="list" aria-label="Běžící kontejnery">
      {[...groups].map(([project, list]) => {
        const isCollapsed = collapsed.has(project);
        return (
          <div key={project || '-'} class="docker-group">
            {(project || groups.size > 1) && (
              <div
                class="docker-group-head"
                onClick={() => {
                  const n = new Set(collapsed);
                  if (isCollapsed) n.delete(project);
                  else n.add(project);
                  setCollapsed(n);
                }}
                title={project ? `Compose projekt ${project}` : 'Kontejnery mimo compose'}
              >
                {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                <span>{project || 'Samostatné'}</span>
                <span class="git-count">{list.length}</span>
              </div>
            )}
            {!isCollapsed &&
              list.map((c) => (
                <div
                  key={c.id}
                  role="listitem"
                  class="docker-row"
                  data-container={c.name}
                  tabIndex={0}
                  title={`${c.name}\n${c.image}\n${c.status}`}
                  onClick={() => openContainer(c.id)}
                  onKeyDown={(e) => e.key === 'Enter' && openContainer(c.id)}
                >
                  <span class={`docker-dot ${stateClass(c)}`} />
                  <div class="docker-row-main">
                    <div class="docker-name">{c.name}</div>
                    <div class="docker-sub muted small">
                      <PortList ports={c.ports} max={3} />
                      {!c.ports.some((p) => p.hostPort !== null) && <span class="docker-image">{c.image}</span>}
                    </div>
                  </div>
                  <ChevronRight size={13} class="muted" />
                </div>
              ))}
          </div>
        );
      })}
    </div>
  );
}

function Row({ label, children, mono }: { label: string; children: preact.ComponentChildren; mono?: boolean }) {
  return (
    <tr>
      <td class="muted">{label}</td>
      <td class={mono ? 'mono' : ''}>{children}</td>
    </tr>
  );
}

function ContainerDetail({ id, list }: { id: string; list: DockerContainer[] }) {
  const st = containerDetail.value?.id === id ? containerDetail.value : null;
  const d: DockerContainerDetail | null = st?.data ?? null;
  const fromList = list.find((c) => c.id === id);
  const [showEnv, setShowEnv] = useState(false);
  const busy = !!stopping.value[id];
  const name = d?.name ?? fromList?.name ?? id.slice(0, 12);

  return (
    <div class="docker-detail" data-container-detail={name}>
      <div class="docker-detail-head">
        <button class="icon-btn" title="Zpět na seznam" aria-label="Zpět na seznam kontejnerů" onClick={closeContainer}>
          <ArrowLeft size={15} />
        </button>
        <span class={`docker-dot ${d ? stateClass({ state: d.state.status, status: d.state.health === 'unhealthy' ? 'unhealthy' : '' }) : 'off'}`} />
        <b class="docker-detail-name" title={name}>
          {name}
        </b>
      </div>
      {st?.gone && <div class="warn-text small docker-note">Kontejner už neexistuje (byl zastaven s --rm nebo odstraněn).</div>}
      {st?.error && <div class="field-error small docker-note">{st.error}</div>}
      {!d && !st?.gone && !st?.error && <div class="muted small docker-note">Načítám detail…</div>}
      {d && (
        <>
          <div class="docker-actions">
            <button
              class="btn btn-small btn-danger"
              disabled={!d.state.running || busy}
              title={d.state.running ? 'docker stop (SIGTERM, po 10 s SIGKILL)' : 'Kontejner neběží'}
              onClick={() =>
                void stopContainer({ id: d.id, name: d.name, image: d.image, autoRemove: d.autoRemove, compose: d.compose, devcontainer: d.devcontainer })
              }
            >
              <Square size={11} /> {busy ? 'Zastavuji…' : 'Zastavit'}
            </button>
            <button class="btn btn-small" title="Kopírovat ID kontejneru" onClick={() => copy(d.id, 'ID kontejneru')}>
              <Copy size={11} /> ID
            </button>
          </div>
          <table class="kv docker-kv">
            <tbody>
              <Row label="Stav">
                {d.state.status}
                {d.state.health && ` · ${d.state.health}`}
                {d.state.restartCount > 0 && ` · restartů ${d.state.restartCount}`}
                {!d.state.running && d.state.exitCode !== null && ` · kód ${d.state.exitCode}`}
              </Row>
              <Row label="Image">{d.image}</Row>
              <Row label="ID" mono>
                {d.id.slice(0, 12)}
              </Row>
              <Row label="Vytvořen">{fmtTime(d.created)}</Row>
              <Row label={d.state.running ? 'Běží od' : 'Ukončen'}>{fmtTime(d.state.running ? d.state.startedAt : d.state.finishedAt)}</Row>
              <Row label="Příkaz" mono>
                <span class="docker-cmd" title={d.command}>
                  {d.command || '–'}
                </span>
              </Row>
              {d.workingDir && (
                <Row label="Adresář" mono>
                  {d.workingDir}
                </Row>
              )}
              {d.user && <Row label="Uživatel">{d.user}</Row>}
              <Row label="Restart">
                {d.restartPolicy ?? 'ne'}
                {d.autoRemove ? ' · --rm (smaže se po zastavení)' : ''}
              </Row>
            </tbody>
          </table>

          <div class="section-title">Porty</div>
          {d.ports.length === 0 ? (
            <div class="muted small docker-note">Žádné porty.</div>
          ) : (
            <ul class="docker-detail-list small">
              {d.ports.map((p) => (
                <li key={`${p.hostIp}-${p.hostPort}-${p.containerPort}-${p.protocol}`}>
                  {p.hostPort !== null ? (
                    <>
                      <PortList ports={[p]} /> <span class="muted">{p.hostIp ?? ''}</span>
                    </>
                  ) : (
                    <span class="muted">
                      {p.containerPort}/{p.protocol} – nepublikovaný
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}

          {d.compose && (
            <>
              <div class="section-title">Compose</div>
              <table class="kv docker-kv">
                <tbody>
                  <Row label="Projekt">{d.compose.project}</Row>
                  <Row label="Služba">{d.compose.service}</Row>
                  {d.compose.workingDir && (
                    <Row label="Adresář" mono>
                      <div class="docker-path-tail" title={d.compose.workingDir}>
                        <bdi>{d.compose.workingDir}</bdi>
                      </div>
                    </Row>
                  )}
                  {d.compose.configFiles.length > 0 && (
                    <Row label="Soubory" mono>
                      {d.compose.configFiles.map((f) => (
                        <div key={f} class="docker-path-tail" title={f}>
                          <bdi>{f}</bdi>
                        </div>
                      ))}
                    </Row>
                  )}
                </tbody>
              </table>
            </>
          )}
          {d.devcontainer && <div class="muted small docker-note">Dev Container: {d.devcontainer}</div>}

          <div class="section-title">Sítě</div>
          {d.networks.length === 0 ? (
            <div class="muted small docker-note">Žádné.</div>
          ) : (
            <ul class="docker-detail-list small">
              {d.networks.map((n) => (
                <li key={n.name}>
                  {n.name} {n.ip && <span class="muted mono">{n.ip}</span>}
                </li>
              ))}
            </ul>
          )}

          <div class="section-title">Připojené svazky ({d.mounts.length})</div>
          {d.mounts.length === 0 ? (
            <div class="muted small docker-note">Žádné.</div>
          ) : (
            <ul class="docker-detail-list small">
              {d.mounts.map((m) => (
                <li key={m.destination} title={`${m.type}: ${m.source} → ${m.destination}${m.readOnly ? ' (jen čtení)' : ''}`}>
                  <span class="mono docker-path">{m.destination}</span>
                  <span class="muted docker-path">
                    ← {m.type === 'volume' ? 'svazek ' : ''}
                    {m.source}
                    {m.readOnly ? ' (ro)' : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}

          <div class="section-title">
            <button class="link-btn small" onClick={() => setShowEnv(!showEnv)} aria-expanded={showEnv}>
              {showEnv ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Proměnné prostředí ({d.envNames.length})
            </button>
          </div>
          {showEnv && (
            <div class="small docker-note">
              <div class="muted">Jen názvy – hodnoty můžou obsahovat tajemství (zobrazí je `docker inspect` v terminálu).</div>
              <div class="mono docker-env">{d.envNames.join(', ')}</div>
            </div>
          )}
          <div class="muted small docker-note">
            Štítků: {d.labels}. Celý záznam: <code>docker inspect {d.name}</code>
            <button class="icon-btn" title="Kopírovat příkaz" onClick={() => copy(`docker inspect ${d.name}`, 'Příkaz')}>
              <Copy size={11} />
            </button>
          </div>
        </>
      )}
    </div>
  );
}
