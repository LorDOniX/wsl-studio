# Architektura WSL Studio

Podrobný návrh všech etap je v [`navrh-implementace.md`](navrh-implementace.md). Tento dokument popisuje **implementovaný** stav (etapy 0–3 = MVP).

## Procesy

```text
Windows Chrome/Edge ──HTTP/WS──► 127.0.0.1:4170  node server/dist/index.js  (Fastify + ws)
                                   │  REST /api/*, WS /ws/events, WS /ws/terminal/:id, statické UI
                                   ├─ node-pty ─► `tmux -L wsl-studio attach-session -t =wsls_<id>` (1 klient na okno)
                                   └─ execFile ─► `tmux -L wsl-studio new-session | kill-session | list-sessions …`

tmux server (-L wsl-studio, samostatný démon) ─► session wsls_<id> ─► bash -l (cwd = kořen projektu)
                                               └► session wsls_<id> (kind=run, remain-on-exit) ─► $SHELL -lic 'exec "$0" "$@"' npm run dev -- …

Náhled: iframe v IDE ──HTTP/WS (HMR)──► localhost:<previewPort>  (dev server úlohy, jiný origin než IDE)
```

Ve vývoji (`npm run dev`) servíruje UI Vite na `127.0.0.1:5173` a `/api` a `/ws` (včetně WS upgrade) proxuje na backend `127.0.0.1:4171`. Host i Origin zůstávají `localhost:5173` a backend je v dev režimu povoluje.

## Moduly backendu

| Soubor | Odpovědnost |
|---|---|
| `server/src/index.ts` | start, výpis přihlašovací URL, graceful shutdown (tmux se nezastavuje) |
| `server/src/app.ts` | sestavení Fastify, bezpečnostní hook `onRequest`, error handler, statika |
| `server/src/config.ts` | načtení, validace a vytvoření `config.json` |
| `server/src/state-store.ts` | atomické JSON soubory (tmp → fsync → rename, `0600`) |
| `security/origin-policy.ts` | allowlist Host/Origin, `Sec-Fetch-Site` |
| `security/auth.ts` | bootstrap tokeny, session (hash na disku), WS tickety, cookie |
| `security/headers.ts` | CSP a další hlavičky |
| `services/project-service.ts` | kořeny, procházení adresářů, registrace projektů (realpath + kontrola kořene) |
| `services/tmux.ts` | nízkoúrovňové příkazy tmux, generování `tmux.conf`, sanitizace prostředí |
| `services/terminal-manager.ts` | relace, sladění s tmux, WS klienti, role writer/observer, flow control |
| `services/pty-loader.ts` | líné načtení `node-pty` s čitelnou chybou |
| `services/health-service.ts` | verze nástrojů (tmux, git, rg, node-pty), distribuce |
| `services/path-guard.ts` | jediné místo pro převod relativní cesty na absolutní: normalizace, `realpath` uvnitř kořene, symlinky jen uvnitř projektu, zákaz zápisu do `.git` |
| `services/file-service.ts` | výpis adresáře, čtení (text/obrázek/binární/příliš velký, EOL, BOM), zápis s revizí (sha256) a atomickým přejmenováním, CRUD položek, zámek per soubor |
| `services/ignore.ts` | pravidla `files.hide`/`files.exclude` (picomatch), globy pro `rg` |
| `services/search-service.ts` | seznam souborů (`rg --files`, fallback průchod FS) s 5s cache, fuzzy hledání názvů |
| `services/watcher-service.ts` | chokidar per projekt s ref-countem, dávky po 150 ms, >500 změn → `fs-resync`, polling na drvfs/9p, čekání na `ready` |
| `services/scripts.ts` | skripty z `package.json` (max 1 MB), detekce správce balíčků (lockfile → `packageManager` → npm), sestavení příkazu, detekce loopback URL z výstupu (bez ANSI, preferuje „Local“) |
| `services/process-tree.ts` | čtení `/proc/<pid>/stat` (ppid, starttime, stav), strom potomků, ověření identity procesu (PID + starttime, ne zombie), signály jen na zadaný seznam |
| `services/net-probe.ts` | test obsazenosti portu (TCP 127.0.0.1 a ::1), HTTP sonda na loopback, vyhodnocení `X-Frame-Options` a CSP `frame-ancestors` vůči originu IDE |
| `services/run-manager.ts` | konfigurace a běhy úloh (`runs.json`), start/restart/stop/zavření, smyčka sledování (500 ms), ring buffer Výstupu (300/projekt), obnova po restartu backendu |
| `routes/runs.ts` | `/api/projects/:id/scripts`, `run-configs`, `runs`, `output`, `preview-check`; `/api/runs`, `/api/runs/:id/stop`, `DELETE /api/runs/:id` |
| `websocket/upgrade.ts` | autorizace WS handshaku před upgradem |
| `websocket/events-hub.ts` | `/ws/events` se sekvenčními čísly (per klient), odběr projektů (`subscribe`/`unsubscribe`) |

## Souborový tok

1. Klient po výběru projektu pošle na `/ws/events` `subscribe`. Server spustí (nebo znovupoužije) watcher, počká na jeho počáteční průchod a pošle tomuto klientovi `watch-status` a `subscribed`.
2. Na `subscribed` (a na `fs-resync`, reconnect nebo díru v `seq`) si klient znovu načte rozbalené adresáře a zkontroluje revize otevřených souborů. Tím se dorovnají změny, které nastaly před zahájením sledování.
3. Změny chodí jako `fs` dávky (`add`/`change`/`unlink`/`addDir`/`unlinkDir`). Explorer znovu načte jen dotčené načtené adresáře. Editor u otevřených souborů porovná revizi: čistý buffer se aktualizuje, buffer s neuloženými změnami přejde do konfliktu.
4. `PUT /file` s `expectedRevision`: neshoda → `409 REVISION_CONFLICT` a nic se nezapíše. `null` znamená „vytvořit, jen pokud neexistuje“.

## Tok úlohy (Run)

1. `POST /api/projects/:id/runs {configId | script, restart?, ignorePortInUse?}`. Server ověří, že skript v `package.json` existuje. Pokud konfigurace chybí, vytvoří ji. Aktivní běh stejné konfigurace vrátí `409 RUN_ACTIVE` (s `restart` se nejdřív zastaví). Obsazený port náhledu vrátí `409 PORT_IN_USE`.
2. Relace úlohy je tmux session s `@wsls_kind=run` a `remain-on-exit on`: po skončení procesu zůstane panel i log a dá se přečíst `pane_dead_status`/`pane_dead_signal`. Opakované spuštění použije `clear-history` + `respawn-pane` na stejné relaci.
3. Smyčka sledování každých 500 ms čte `list-panes` (`pane_dead`, status, `pane_pid`). Při `starting → running` ověřuje připravenost HTTP požadavkem na `previewPort` + `previewPath`. Po `readyTimeoutMs` (od posledního startu nebo změny portu) zapíše jen varování. Prvních 120 s čte `capture-pane` a hledá URL, kterou nabídne k převzetí do konfigurace.
4. Konec: `pane_dead=1` může přijít dřív než status (EOF vs. SIGCHLD), proto se na status čeká až 1 s. Výsledek je `stopped` (Stop nebo kód 0), jinak `failed`.
5. **Stop:** snímek stromu procesů (`pane_pid` + potomci, každý s `starttime`) → `send-keys C-c` → čekání 5 s → SIGTERM procesům ze snímku, které jsou pořád tytéž (stejný starttime) → 5 s → SIGKILL → 5 s. Stav se uzavře, až žádný proces ze snímku nežije (a panel je mrtvý). Po smrti vedoucího procesu jádro pošle SIGHUP skupině na popředí, s tím se počítá.
6. Ukončení relace úlohy z panelu terminálů (událost `removed` terminal manageru) úlohu odebere. Po restartu backendu `init` zahodí běhy bez relace a u aktivních obnoví sledování.
7. Události: `run`, `run-removed` (všem), `run-configs` a `output` (odběratelům projektu).

### Náhled a bridge

- Klient vloží `http://localhost:<previewPort><previewPath>` do iframe se `sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads allow-pointer-lock"` (bez `allow-top-navigation`) a `referrerpolicy="no-referrer"`. `allow-same-origin` je potřeba kvůli storage/HMR aplikace. Izolaci od IDE zajišťuje odlišný origin (jiný port).
- Před vložením se zavolá `GET /api/projects/:id/preview-check?port&path`: povolený je jen loopback a port z konfigurací/běhů projektu (jinak `403 PORT_NOT_ALLOWED`). Výsledek `{reachable, frameable, reason, status}` určí, zda náhled vloží stránku, nebo ukáže důvod a „Otevřít v nové kartě“.
- Bridge (`postMessage`): IDE pošle `init` do přesného originu náhledu. Zprávy z iframe přijme jen při `event.origin === previewOrigin && event.source === iframe.contentWindow`, validuje je zod schématem `BridgeMessage` a omezuje na 20/s. Příkazy kamery posílá jen tehdy, když aplikace v `hello` ohlásila schopnost `camera`.

## Terminálový tok

1. `POST /api/projects/:id/terminals` → `tmux new-session -d -s wsls_<id> -c <root> -x -y -e TERM_PROGRAM=wsl-studio -- <shell> -l ; set-option -t =wsls_<id>: @wsls_id … ; …`.
   Metadata (`@wsls_id`, `@wsls_project`, `@wsls_kind`) jsou uložená přímo v tmux, takže relace jdou obnovit i bez `sessions.json`.
2. Klient si vyžádá `POST /api/ws-ticket {target: "terminal:<id>"}` a otevře `WS /ws/terminal/<id>?ticket=…&cols=…&rows=…`.
3. Server spustí přes node-pty `tmux attach-session`. První okno dostane roli `writer`, další okna `observer` (`-f read-only,ignore-size`).
4. Výstup PTY se sdružuje (5 ms / 32 KB) a posílá jako **binární rámce**. Klient po zpracování v xterm (callback `write`) posílá `{type:"ack", bytes}`. Server nad 2 MB nepotvrzených dat volá `pty.pause()`, pod 512 KB `resume()`, a nad 8 MB ve frontě WebSocketu klienta odpojí s kódem `4408`.
5. Odpojení = `SIGHUP` tmux klientovi, relace zůstává. Ukončení = `tmux kill-session`.
6. Každé 2 s se stav slaďuje se skutečností (`list-sessions`). Konec shellu (`exit`) se pozná i z ukončení klienta a ověří přes `has-session`. Změny se rozesílají přes `/ws/events`.

### Protokol `/ws/terminal/:id`

| Směr | Rámec | Obsah |
|---|---|---|
| klient → server | text | `{"type":"input","data":"…"}` (≤ 64 Ki znaků), `{"type":"resize","cols":1–500,"rows":1–200}`, `{"type":"ack","bytes":n}`, `{"type":"takeover"}`, `{"type":"detach"}` |
| server → klient | binární | výstup PTY (UTF-8 bajty) |
| server → klient | text | `{"type":"status","state":"attached","role":"writer"\|"observer"}`, `{"type":"exit","code":…}`, `{"type":"error","code":"…","message":"…"}` |

Close kódy: `4404` relace neexistuje, `4410` relace skončila, `4429` příliš mnoho oken, `4408` pomalý klient, `4503` node-pty nedostupný, `4500` tmux klient spadl (klient se znovu připojí), `4400` porušení protokolu.

### Stavy relace

| Stav | Význam |
|---|---|
| `attached` | tmux session existuje a backend má ≥ 1 připojené okno |
| `detached` | session existuje, žádné okno |
| `exited` | session neexistuje (skončila nebo zmizela při restartu tmux) |
| `unavailable` | tmux není k dispozici, stav nelze ověřit |

## Klient

- `client/src/app/store.ts`: globální stav (signály), autentizace, layout (localStorage `wsls:v1:*`), relace, události.
- `client/src/services/terminal-conn.ts`: WS relace, backoff (0,5 s × 2ⁿ, strop 10 s, ±20 % jitter, max. 10 pokusů), flow control, zahazování vstupu během výpadku.
- `client/src/features/terminal/TerminalView.tsx`: xterm.js (fit, unicode11, web-links, webgl s fallbackem), `ResizeObserver` → resize, klávesy pro kopírování a vkládání.
- Otevřené terminály zůstávají v DOM (skryté), takže přepnutí záložky zachová scrollback i spojení.
- `client/src/app/App.tsx`: grid layout podle mockupu, splittery (myš, klávesnice, dvojklik = výchozí velikost), skrývání panelů, globální zkratky.
- `client/src/features/editor/editor-store.ts`: otevřené soubory, Monaco modely (jeden model na soubor, jedna instance editoru, view state per záložka), revize, konflikty, autosave, obnova záložek po reloadu (`project:<id>:editor`), diagnostika → Problémy. Monaco se načítá líně (vlastní chunk) s workery pro TS/JSON/CSS/HTML.
- `client/src/features/explorer/Explorer.tsx`: líně načítaný strom, rozbalené složky v localStorage, kontextové menu, drag & drop, klávesnice.
- `client/src/features/search/SearchView.tsx`, `features/problems/ProblemsPanel.tsx`: Ctrl+P a panel Problémy.
- `client/src/features/run/run-store.ts`: běhy, konfigurace, skripty, Výstup (signály), dorovnání stavu po `subscribed`/`fs-resync`, obnova skriptů při změně `package.json`/lockfilu, akce (start s dotazem na restart a obsazený port, stop, zavření, „Použít pro náhled“).
- `client/src/features/run/RunView.tsx`: tlačítko ▶ s nabídkou v horní liště, pohled Úlohy/Konfigurace/Skripty, dialog konfigurace.
- `client/src/features/preview/PreviewPanel.tsx`: výběr úlohy, viewporty, stavy náhledu (neběží / čeká na port / nedostupné / nelze vložit), iframe, bridge, statistiky a ovládání kamery.
- `client/src/features/output/OutputPanel.tsx`: panel Výstup.

## Testy

- `tests/unit`: cesty, origin policy, auth (bootstrap, rate limit, tickety, oprávnění souborů), sanitizace env, projekty (traversal, symlink únik).
- `tests/integration`: reálný HTTP server a tmux na odděleném socketu. Pokrývá HTTP/WS autorizaci, interaktivní bash, Unicode/ANSI, resize, Ctrl+C, detach/reattach, observer/takeover, nezávislé relace, restart backendu, terminate, `exit`, neplatné zprávy a velký výstup.
- `tests/unit`: navíc `file-service` (revize, EOL/BOM, binární detekce, atomický zápis, symlinky, `.git`) a `search` (fuzzy, ignorovací pravidla).
- `tests/integration/files.test.ts`: souborové API, 409 konflikt, traversal, CRUD s potvrzením, hlavičky `raw`, hledání bez `node_modules`, meta projektu, cwd terminálu, watcher přes WS (`subscribed`, `seq` bez děr, `fs-resync` nad 500 změn, odhlášení).
- `tests/unit/runs.test.ts`: parsování `/proc`, strom procesů (signál jen potomkům, recyklované PID), detekce URL, příkaz úlohy, skripty a správce balíčků, `X-Frame-Options`/`frame-ancestors`, schémata konfigurace a bridge.
- `tests/integration/runs.test.ts`: reálný tmux a Node server ve fixture projektu: start → ready, detekce URL, log, `preview-check`, Stop s eskalací SIGTERM/SIGKILL jen na strom (vnuci, procesy mimo strom přežijí), `failed` s kódem, obsazený port, port IDE, `X-Frame-Options: DENY`, restart backendu, ukončení relace úlohy.
- `tests/e2e`: produkční build v headless Chromiu. `studio.spec.ts` pokrývá přihlášení, přidání projektu, terminál, reload, restart backendu, dva terminály, layout a útok z jiného localhost originu. `files.spec.ts` pokrývá Explorer, editaci a Ctrl+S, obnovu záložek, externí změnu, konflikt s diffem a přepsáním, CRUD v Exploreru, obrázek, Ctrl+P, Problémy a CSP s Monaco workery. `run.spec.ts` pokrývá spuštění Vite projektu z UI, „Použít pro náhled“, náhled, bridge, pokusy iframe o přístup k DOM, API a WS IDE, HMR po Ctrl+S v Monacu a Stop s uvolněním portu. `three.spec.ts` spustí `examples/three-terrain` (pokud má nainstalované závislosti) a ověří skutečné statistiky z `renderer.info` a ovládání kamery.
