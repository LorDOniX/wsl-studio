import { useCallback, useEffect, useState } from 'preact/hooks';
import type { GitResetPreview, GitStash } from '@wsls/shared';
import { errorMessage } from '../../services/api';
import { Modal } from '../../components/Dialog';
import {
  closeGitDialog,
  dirtyPathsUnder,
  fetchQuiet,
  gitBusy,
  gitDialog,
  gitStates,
  loadResetPreview,
  loadStashes,
  resetToUpstream,
  stashApply,
  stashDrop,
  stashPush,
} from './git-store';

/** Dialogy Gitu se stavem (seznam stashů, náhled resetu); vykresluje se jednou v App pod DialogHost. */
export function GitDialogs() {
  const d = gitDialog.value;
  if (!d) return null;
  return d.kind === 'stash' ? <StashDialog key={`s:${d.pid}`} pid={d.pid} /> : <ResetDialog key={`r:${d.pid}`} pid={d.pid} />;
}

const fmtDate = (iso: string) => {
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? iso : t.toLocaleString('cs-CZ', { dateStyle: 'short', timeStyle: 'short' });
};

/* ---------------- stash ---------------- */

function StashDialog({ pid }: { pid: string }) {
  const [list, setList] = useState<GitStash[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [untracked, setUntracked] = useState(false);
  /** hash stashe čekajícího na potvrzení smazání */
  const [confirmDrop, setConfirmDrop] = useState<string | null>(null);
  const busy = gitBusy.value[pid] ?? null;
  const st = gitStates.value[pid]?.data;
  const changes = st?.isRepo ? st.staged.length + st.unstaged.length + st.conflicted.length : 0;
  const untrackedCount = st?.isRepo ? st.untracked.length : 0;
  const dirty = dirtyPathsUnder(pid, null);

  const reload = useCallback(async () => {
    try {
      setList(await loadStashes(pid));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [pid]);
  useEffect(() => void reload(), [reload]);

  const after = async (ok: Promise<boolean>, resetForm = false) => {
    setConfirmDrop(null);
    if ((await ok) && resetForm) {
      setMessage('');
      setUntracked(false);
    }
    await reload();
  };

  return (
    <Modal title="Stash" onClose={closeGitDialog} wide>
      <div class="modal-body git-dialog" data-git-dialog="stash">
        <form
          class="git-stash-form"
          onSubmit={(e) => {
            e.preventDefault();
            void after(stashPush(pid, message, untracked), true);
          }}
        >
          <div class="field-row">
            <input
              class="input"
              placeholder="Popis (nepovinný)"
              aria-label="Popis stashe"
              maxLength={500}
              value={message}
              onInput={(e) => setMessage((e.target as HTMLInputElement).value.replace(/[\u0000-\u001f\u007f]/g, ''))}
            />
            <button type="submit" class="btn btn-primary" disabled={!!busy || (changes === 0 && !(untracked && untrackedCount > 0))}>
              Uložit do stash
            </button>
          </div>
          <label class="git-check small">
            <input type="checkbox" checked={untracked} onChange={(e) => setUntracked((e.target as HTMLInputElement).checked)} /> i nesledované soubory (
            {untrackedCount})
          </label>
          <p class="muted small">
            {changes} změněných sledovaných souborů. Stash uloží necommitnuté změny a pracovní kopii vrátí na HEAD
            {st?.isRepo && st.prefix ? ` – jen v adresáři projektu (${st.prefix})` : ''}.
          </p>
          {dirty.length > 0 && <p class="warn-text small">V editoru máš {dirty.length} neuložených souborů – stash se týká jen obsahu na disku.</p>}
        </form>

        <div class="git-dialog-sub">Uložené stashe</div>
        {error && <div class="field-error small">{error}</div>}
        {!list && !error && <div class="muted small">Načítám…</div>}
        {list && list.length === 0 && <div class="muted small">Žádné uložené stashe.</div>}
        {list && list.length > 0 && (
          <div class="git-stash-list">
            {list.map((s) => (
              <div class="git-stash-row" key={s.hash} data-stash-index={s.index}>
                <div class="git-stash-info">
                  <code>stash@{`{${s.index}}`}</code> <span class="git-stash-msg">{s.message}</span>
                  <div class="muted small">{fmtDate(s.date)}</div>
                </div>
                {confirmDrop === s.hash ? (
                  <div class="git-stash-actions">
                    <span class="warn-text small">Smazat nevratně?</span>
                    <button class="btn btn-small btn-danger" disabled={!!busy} onClick={() => void after(stashDrop(pid, s))}>
                      Smazat
                    </button>
                    <button class="btn btn-small" onClick={() => setConfirmDrop(null)}>
                      Ne
                    </button>
                  </div>
                ) : (
                  <div class="git-stash-actions">
                    <button
                      class="btn btn-small"
                      disabled={!!busy}
                      title="Obnovit změny a stash ponechat (git stash apply)"
                      onClick={() => void after(stashApply(pid, s, false))}
                    >
                      Apply
                    </button>
                    <button
                      class="btn btn-small"
                      disabled={!!busy}
                      title="Obnovit změny a stash odstranit (git stash pop)"
                      onClick={() => void after(stashApply(pid, s, true))}
                    >
                      Pop
                    </button>
                    <button class="btn btn-small" disabled={!!busy} title="Smazat stash (git stash drop)" onClick={() => setConfirmDrop(s.hash)}>
                      Smazat…
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
      <div class="modal-actions">
        <button class="btn" onClick={closeGitDialog}>
          Zavřít
        </button>
      </div>
    </Modal>
  );
}

/* ---------------- srovnat s remote (reset --hard @{upstream}) ---------------- */

function ResetDialog({ pid }: { pid: string }) {
  const [p, setP] = useState<GitResetPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [backup, setBackup] = useState(true);
  const [removeUntracked, setRemoveUntracked] = useState(false);
  const busy = gitBusy.value[pid] ?? null;

  const reload = useCallback(async () => {
    setError(null);
    try {
      setP(await loadResetPreview(pid));
    } catch (err) {
      setP(null);
      setError(errorMessage(err));
    }
  }, [pid]);
  useEffect(() => void reload(), [reload]);

  const fetchAndReload = async () => {
    await fetchQuiet(pid);
    await reload();
  };

  const run = async () => {
    if (!p) return;
    if (await resetToUpstream(pid, p, backup && p.changedTotal > 0, removeUntracked && p.untrackedTotal > 0)) closeGitDialog();
    else await reload(); // např. STATE_CHANGED – ukázat aktuální náhled
  };

  const dirty = dirtyPathsUnder(pid, null);
  const nothing = p && p.head === p.upstreamHash && p.changedTotal === 0 && p.changedOutside === 0 && (!removeUntracked || p.untrackedTotal === 0);

  return (
    <Modal title="Srovnat s remote (git reset --hard)" onClose={closeGitDialog} wide>
      <div class="modal-body git-dialog" data-git-dialog="reset">
        {error && <div class="field-error small">{error}</div>}
        {!p && !error && <div class="muted small">Načítám náhled…</div>}
        {p && (
          <>
            <p>
              Větev <b>{p.branch}</b> ({p.head.slice(0, 7)}) se nastaví přesně na <b>{p.upstream}</b> ({p.upstreamHash.slice(0, 7)}) podle posledního fetch.
            </p>
            {p.prefix && (
              <div class="git-banner warn small">
                Projekt je podadresář repozitáře ({p.prefix}) – reset se týká <b>celého repozitáře</b>
                {p.changedOutside > 0 ? `, včetně ${p.changedOutside} změn mimo projekt` : ''}.
              </div>
            )}
            {p.operation && <div class="git-banner warn small">Probíhá {p.operation} – reset ho ukončí a rozpracovaný stav zahodí.</div>}

            <div class="git-dialog-sub" data-reset-section="lost">
              {p.lostTotal ? (
                <span class="warn-text">Lokální commity, které remote nemá ({p.lostTotal}) – zůstanou jen v reflogu</span>
              ) : (
                'Žádné lokální commity navíc'
              )}
            </div>
            {p.lostTotal > 0 && (
              <ul class="git-path-list">
                {p.lost.slice(0, 12).map((c) => (
                  <li key={c.hash}>
                    <code>{c.hash}</code> {c.subject}
                  </li>
                ))}
                {p.lostTotal > Math.min(12, p.lost.length) && <li class="muted">… a dalších {p.lostTotal - Math.min(12, p.lost.length)}</li>}
              </ul>
            )}
            {p.behind > 0 && <p class="muted small">Z remote přibude {p.behind} commitů.</p>}

            <div class="git-dialog-sub" data-reset-section="changed">
              {p.changedTotal ? `Necommitnuté změny sledovaných souborů (${p.changedTotal})` : 'Žádné necommitnuté změny sledovaných souborů'}
            </div>
            {p.changedTotal > 0 && (
              <>
                <ul class="git-path-list">
                  {p.changed.slice(0, 12).map((f) => (
                    <li key={f}>
                      <code>{f}</code>
                    </li>
                  ))}
                  {p.changedTotal > Math.min(12, p.changed.length) && <li class="muted">… a dalších {p.changedTotal - Math.min(12, p.changed.length)}</li>}
                </ul>
                <label class="git-check small">
                  <input type="checkbox" checked={backup} onChange={(e) => setBackup((e.target as HTMLInputElement).checked)} /> nejdřív je zálohovat do stash
                  (doporučeno)
                </label>
                {!backup && <p class="warn-text small">Bez zálohy se změny nevratně zahodí.</p>}
              </>
            )}

            <div class="git-dialog-sub" data-reset-section="untracked">
              {p.untrackedTotal ? `Nesledované soubory v projektu (${p.untrackedTotal}) – reset je nechá být` : 'Žádné nesledované soubory'}
            </div>
            {p.untrackedTotal > 0 && (
              <>
                <label class="git-check small">
                  <input type="checkbox" checked={removeUntracked} onChange={(e) => setRemoveUntracked((e.target as HTMLInputElement).checked)} /> přesunout je
                  do koše IDE (jako git clean, ale vratně)
                </label>
                {removeUntracked && (
                  <ul class="git-path-list">
                    {p.untracked.slice(0, 12).map((f) => (
                      <li key={f}>
                        <code>{f}</code>
                      </li>
                    ))}
                    {p.untrackedTotal > Math.min(12, p.untracked.length) && (
                      <li class="muted">… a dalších {p.untrackedTotal - Math.min(12, p.untracked.length)}</li>
                    )}
                  </ul>
                )}
              </>
            )}
            {dirty.length > 0 && <p class="warn-text small">V editoru máš {dirty.length} neuložených souborů – po resetu uvidíš konflikt s diskem.</p>}
            <p class="muted small">
              Předchozí HEAD se vypíše do Výstupu; vrátit se dá přes <code>git reset --hard {p.head.slice(0, 12)}</code> (dokud ho neuklidí reflog).
            </p>
          </>
        )}
      </div>
      <div class="modal-actions">
        <button class="btn" disabled={!!busy} title="Stáhnout aktuální stav remote a přepočítat náhled" onClick={() => void fetchAndReload()}>
          Fetch a obnovit
        </button>
        <div class="topbar-spacer" />
        <button class="btn" onClick={closeGitDialog}>
          Zrušit
        </button>
        <button
          class="btn btn-danger"
          disabled={!p || !!busy || !!nothing}
          title={nothing ? 'Lokální stav už odpovídá remote' : undefined}
          onClick={() => void run()}
        >
          {busy === 'Srovnat s remote' ? 'Probíhá…' : `Srovnat s ${p?.upstream ?? 'remote'}`}
        </button>
      </div>
    </Modal>
  );
}
