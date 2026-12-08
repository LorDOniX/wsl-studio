# WSL Studio – návrh implementace

**Vstupy:** `docs/WSL-Studio-zadani.md`, `docs/WSL-Studio-vizualizace.png`
**Stav:** etapy 0–3 (MVP) a 4 (Git) implementovány a otestovány (viz `docs/acceptance.md`), etapy 5–6 jsou zatím jen návrh.
**Datum:** 2026-12-07, stav aktualizován 2026-12-08

Dokument prochází zadání bod po bodu a ke každému uvádí konkrétní technické rozhodnutí, způsob implementace, rizika a způsob ověření. Číslování sekcí odpovídá zadání tam, kde to dává smysl.

---

## 0. Zjištěný stav prostředí (ověřeno v této WSL)

| Položka | Zjištěno | Dopad na návrh |
|---|---|---|
| Distribuce | Ubuntu 24.04.5 LTS (`WSL_DISTRO_NAME=Ubuntu-24.04`) | cílová platforma |
| Síťový režim WSL | `nat` | localhost forwarding z Windows nutno ověřit ručně (viz §4) |
| Node.js | výchozí `v27.0.0-alpha` (nvm), k dispozici i `v24.2.0` | **projekt připnout na Node 24 LTS** (`.nvmrc`, `engines`), alpha nepoužívat kvůli `node-pty` a stabilitě |
| npm | 12.2.3 | lockfile v3 |
| tmux | 3.4 | podporuje `attach -f read-only,ignore-size`, uživatelské volby `@...`, `remain-on-exit`, `pane_dead_status` |
| terminfo `tmux-256color` | přítomno | lze použít jako `default-terminal` |
| ripgrep | **není nainstalován systémově** (`rg` v shellu je jen funkce Claude Code) | backend `rg` nenajde → `sudo apt install ripgrep`; health check musí chybu hlásit |
| git | 2.43.0 | porcelain v2, `git switch/restore` dostupné |
| Claude Code | `~/.local/bin/claude` | detekce přes login shell |
| Codex CLI | **nenainstalován** | profil zobrazí „nenainstalováno“, ne chybu |
| build toolchain | gcc 13.3, python 3.12 | `node-pty` lze zkompilovat |
| `fs.inotify.max_user_watches` | 1 048 576 | watcher celého projektu (bez ignorovaných složek) je OK |
| `/etc/wsl.conf` | `systemd=true` | lze volitelně provozovat jako `systemd --user` službu (pozor na `KillMode`, §5.4) |

---

## 1. Shrnutí klíčových rozhodnutí

| Oblast | Rozhodnutí | Důvod |
|---|---|---|
| Repo | npm workspaces: `client`, `server`, `shared`; jeden `package-lock.json` | oddělení UI/API/protokolu, jeden `npm ci` |
| UI framework | **Preact + `@preact/signals`** (≈ 5 kB), bez UI knihovny komponent | IDE má desítky stavových komponent (strom, záložky, modaly, seznamy, kontextová menu); čistě imperativní DOM by byl křehký. Monaco a xterm se obalí jako imperativní „ostrůvky“. Alternativa: vanilla TS + vlastní mini-store (viz otevřené otázky) |
| Styly | čisté CSS s custom properties (design tokeny), CSS Grid layout | žádný CSS framework |
| Ikony | `lucide` (tree-shaking jednotlivých ikon) | zadání |
| Backend | Node.js 24 LTS + TypeScript, **Fastify 5** + `ws` (vlastní `upgrade` handler) | Fastify: rychlé, schéma, pino logger; `ws` v režimu `noServer`, aby šlo autorizovat handshake *před* upgradem |
| Validace | **zod** schémata ve `shared/` – sdílí klient i server (REST i WS zprávy) | jedna definice kontraktu, runtime validace |
| Terminál | `node-pty` → `tmux attach` na vyhrazeném serveru `tmux -L wsl-studio` | perzistence relací nezávislá na prohlížeči i backendu |
| Přenos PTY | WS: **binární rámce = výstup terminálu**, textové rámce = JSON řízení | méně režie, xterm umí `write(Uint8Array)` včetně UTF-8 přes hranice chunků |
| Flow control | ACK od klienta (xterm write callback) + `pty.pause()/resume()` | ochrana RAM backendu; tmux sám zahazuje/překresluje pro pomalé klienty |
| Auth | jednorázový bootstrap token (v URL fragmentu) → HttpOnly SameSite=Strict cookie + přesná kontrola Host/Origin/`Sec-Fetch-Site` + vlastní hlavička + jednorázový WS ticket | cookie mezi localhost porty nestačí (§7) |
| Porty | prod `4170`; dev frontend `5173` + backend `4171`; testovací preview projekt `5174` | zadání |
| Persistence | `~/.config/wsl-studio/config.json` (uživatelská konfigurace), `~/.local/state/wsl-studio/*.json` (projekty, relace, run konfigurace, auth), localStorage (UI) | bez SQLite |
| Testy | Vitest (unit + integrace s reálným FS/git/tmux) + Playwright (Chromium ve WSL) | zadání |

---

## 2. Vizuální předloha – převod na komponenty

### 2.1 Rozložení (CSS Grid)

```text
.app (100vw × 100vh, overflow hidden)
├─ TopBar            48 px
├─ Workbench         1fr  (grid: rail | sidebar | splitter | main)
│  ├─ ActivityRail   48 px
│  ├─ SideBar        var(--sidebar-w) výchozí 240 px (min 160, max 50 %)
│  └─ MainArea       (grid rows: top | splitter | bottom)
│     ├─ TopRow      (grid cols: editor | splitter | preview) poměr 55:45
│     │  ├─ EditorGroup  (TabBar + Monaco / ImageViewer / BinaryNotice)
│     │  └─ PreviewPane  (PreviewToolbar + iframe)
│     └─ BottomPanel var(--panel-h) výchozí 32 % (min 120 px)
│        ├─ PanelTabs: Terminál | Git | Problémy (n) | Výstup | Ladění (nedostupné)
│        └─ záložka „Terminál“ = kompozitní pohled z mockupu:
│           SessionList | TerminalView | GitMini | AgentsMini   (vlastní splittery)
└─ StatusBar         26 px
```

- **Splitter** – vlastní komponenta (pointer events + `setPointerCapture`, klávesnice ←/→ po 10 px, dvojklik = výchozí velikost). Velikosti se ukládají jako CSS proměnné do `localStorage` (debounce 300 ms).
- **Skrytí panelů** – sidebar, preview a bottom panel mají `collapsed` stav; tlačítka v TopBaru (ikony „layout“ z mockupu) + zkratky `Ctrl+B` (sidebar), `Ctrl+J` (panel), `Ctrl+Alt+P` (preview).
- **Responzivita** – pod šířkou ≈ 1400 px se v záložce Terminál skryjí sloupce GitMini/AgentsMini (zůstanou dostupné jako samostatné záložky Git a v levém railu); pod ≈ 1100 px se preview přesune do záložky vedle editoru („maximalizace panelů“). Mobil neřešíme.
- **Scroll** pouze uvnitř panelů (`min-height: 0; overflow: auto` na každé grid buňce – klasická past CSS Gridu).
- Každý panel, který obsahuje Monaco/xterm, má `ResizeObserver` → `editor.layout()` / `fitAddon.fit()` (debounce přes `requestAnimationFrame`).

### 2.2 Prvky mockupu a jejich skutečný obsah

| Prvek v mockupu | Implementace | Poznámka |
|---|---|---|
| Logo + „WSL Studio BETA“ | statický text | |
| `Projekt: three-terrain ▼` | ProjectPicker (dropdown se seznamem nedávných, „Přidat projekt…“, „Spravovat…“) | |
| `○ WSL připojeno` | ConnectionPill: stav `připojeno / znovu připojuji (n) / odpojeno` – symbol + text | ne jen barva |
| `▶ Spustit (npm run dev) ▼` | RunSplitButton: hlavní akce = poslední/výchozí run konfigurace, šipka = seznam skriptů | |
| `■` | Stop aktivní run úlohy projektu (disabled, pokud žádná neběží) | |
| ikony layoutu | přepínání sidebar / bottom panel / preview | |
| ⚙ | Nastavení (modal/stránka) | |
| avatar | **vynechat** nebo nahradit menu „Lokální relace → Odhlásit“ | IDE nemá účty |
| Levý rail: soubory, hledání, git, run, kostka, čip, mřížka | Explorer, Hledání, Git (plný), Run & úlohy, Preview nástroje, AI agenti, (Rozšíření – **skryto** do pozdější fáze) | stav ikon s badge (počet změn Git) |
| Záložky editoru s ikonou TS a ×, `+`, `⋮` | TabBar; `●` místo × u neuložených; `+` = nový soubor; `⋮` = zavřít ostatní/uložené | |
| Minimapa | Monaco minimap | |
| `Náhled (Vite) http://localhost:5173 ↗ ↻ ⋮` | PreviewToolbar: název run konfigurace, URL, nová karta, refresh, menu (maximalizace, velikost viewportu) | |
| FPS / Triangles / Draw calls, gizmo, nástroje kamery | **jen pokud cílová aplikace pošle data přes bridge** (§5.5.7); jinak skryto | žádné vymyšlené hodnoty |
| Terminály: WSL·Bash, Vite (npm run dev), Codex, Claude Code | SessionList: všechny relace projektu (shell/run/agent) se skutečným stavem | |
| ikony nad terminálem `+ ⊟ 🗑 …` | nový terminál, split (později – zatím skryto), ukončit (s potvrzením), menu (přejmenovat, odpojit, převzít vstup) | |
| Git mini: větev ▼, ↓ →, Změny (3), checkboxy, zpráva, Commit (3) | GitMini (§5.6); ↓ = pull, → = push (s potvrzením) | |
| AI agenti: Codex (aktivní) ⏸ ■, Claude Code ▶, Nový agent… | AgentsMini (§5.7) – **⏸ pauza se neimplementuje** (není bezpečný mechanismus); ■ = ukončit s potvrzením; ▶ = otevřít/spustit | |
| Log „Codex: Analyzuji…“, „Upravil soubory…“, „Návrh změn připraven“ | **nahrazeno skutečnými událostmi**: relace vytvořena, klient připojen/odpojen, proces skončil (kód), „v projektu se změnilo N souborů“ (bez atribuce agentovi) | zadání §5.7 zakazuje odvozovat stavy z ANSI |
| Problémy (2) | skutečný počet Monaco markerů (error+warning) | |
| Ladění | záložka viditelná, ale `disabled` s tooltipem „Debugger (DAP) – plánováno“ | §5.8 |
| Status bar: `main`, ⟳, `↑0 ↓0`, `WSL: Ubuntu-22.04`, `Node 20.11.1`, `TypeScript 5.4.5`, `Vite 5.4.8`, `Ln 16, Col 25`, `Spaces: 2`, `UTF-8`, `TS`, 🔔 | větev, fetch (⟳ s potvrzením/indikací), ahead/behind, distribuce z backendu, **Node verze backendu** (popisek „Node (backend)“), TypeScript/Vite verze **jen pokud nalezeny v `node_modules` projektu**, pozice kurzoru, odsazení modelu, kódování, jazyk, notifikace | |
| Spodní karty „Rychlý start…“ | **nejsou součást UI** – jsou to popisky mockupu | |

### 2.3 Design tokeny

```css
:root {
  --bg: #15181C; --panel: #1B1F24; --border: #30353D; --text: #D5D9E0; --text-dim: #8B93A1;
  --accent: #8267E8; --blue: #3278C9; --green: #52D38B; --warn: #E5B45E; --error: #E46B75;
  --font-ui: Inter, "Segoe UI", system-ui, sans-serif;
  --font-mono: "Cascadia Code", Consolas, "JetBrains Mono", monospace;
  --topbar-h: 48px; --rail-w: 48px; --statusbar-h: 26px;
}
```

Fonty se berou ze systému Windows (Chrome běží ve Windows) – Cascadia Code a Consolas jsou standardně k dispozici, nic se nebundluje. Monaco téma `wsl-studio-dark` odvozené z `vs-dark` s barvami výše; xterm téma se stejnou paletou.

### 2.4 Ukládání UI stavu

`localStorage`, klíče verzované a oddělené podle projektu:

- `wsls:v1:layout` – velikosti a viditelnost panelů, aktivní záložka spodního panelu, aktivní ikona railu
- `wsls:v1:activeProject`
- `wsls:v1:project:<id>:editor` – otevřené záložky (relativní cesty), aktivní záložka, view state (kurzor, scroll, foldy) pro každý soubor
- `wsls:v1:project:<id>:explorer` – rozbalené složky
- `wsls:v1:project:<id>:terminals` – pořadí a aktivní relace (samotné relace jsou na serveru)
- `wsls:v1:prefs` – motiv (jen tmavý), font a velikost editoru/terminálu, autosave

Při načtení: neplatné/zastaralé hodnoty se tiše zahodí (validace zod), soubory, které už neexistují, se z tabů vyřadí s notifikací.

---

## 3. Technologický stack – konkrétní balíčky

Verze se zafixují při `npm install` do lockfile a ověřené verze se zapíší do README (zadání §3). Orientačně:

**Server (runtime):** `fastify`, `@fastify/static`, `ws`, `node-pty`, `chokidar` (v4 – bez globů, `ignored` jako funkce), `zod`, `picomatch` (ignorovací vzory).
**Client:** `preact`, `@preact/signals`, `monaco-editor`, `@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-unicode11` (šířky emoji/CJK), `@xterm/addon-web-links`, `@xterm/addon-clipboard` (OSC 52 z tmux), `@xterm/addon-webgl` (volitelně, fallback na DOM renderer), `lucide`.
**Dev:** `typescript`, `vite`, `@preact/preset-vite`, `tsx` (watch backendu), `vitest`, `@playwright/test`.

Bez `concurrently` – `npm run dev` spouští malý skript `scripts/dev.mjs` (spawn Vite + `tsx watch`, prefix výstupu, korektní ukončení obou při Ctrl+C).

Nepoužívá se: `simple-git` (vlastní tenký wrapper nad `spawn('git', args)` je jednodušší a plně pod kontrolou), Express, Socket.IO, CSS frameworky, React.

---

## 4. Architektura a spuštění

### 4.1 Procesy a porty

```text
Windows Chrome/Edge
  ├─ http://localhost:4170  ──►  WSL: node server (Fastify, 127.0.0.1:4170) – statický build + /api + /ws
  │                                   ├─ tmux -L wsl-studio (samostatný démon, přežije restart backendu)
  │                                   ├─ chokidar watchery (jen otevřené projekty)
  │                                   └─ krátké procesy: git, rg (spawn, shell:false)
  └─ http://localhost:5173  ──►  WSL: dev server cílového projektu (spuštěný v tmux relaci)  ← iframe preview
```

Vývoj samotného IDE: `npm run dev` → Vite `127.0.0.1:5173` (proxy `/api` a `/ws` s `ws: true` na `127.0.0.1:4171`), backend `127.0.0.1:4171`. Testovací projekt pak běží na `5174` se `strictPort`.

### 4.2 Loopback a WSL forwarding

- Všechny listenery explicitně `host: '127.0.0.1'` (volitelně `::1`, pokud `config.allowIpv6Loopback`). Hodnota `0.0.0.0` je v konfiguraci **odmítnuta validací**.
- V režimu `nat` přeposílá WSL localhost (wslrelay) Windows `localhost:PORT` na loopback VM – očekávám funkčnost, ale **musí se ověřit ručně** (akceptační kritérium). Dokumentovaná adresa: `http://localhost:4170`.
- Kanonický host: `localhost`. Požadavek na `127.0.0.1:4170` je přesměrován na `localhost:4170` (cookie jsou host-only, jinak by se uživatel musel přihlašovat dvakrát).
- Pokud forwarding nefunguje, README popíše diagnostiku (`.wslconfig` `localhostForwarding=true`, případně `networkingMode=mirrored`) – aplikace sama nikdy neotevře port do LAN.

### 4.3 Struktura repozitáře

```text
wsl-studio/
  package.json            # workspaces, skripty dev/build/start/test
  package-lock.json
  .nvmrc                  # 24
  .env.example            # WSL_STUDIO_PORT, WSL_STUDIO_CONFIG_DIR, … (bez tajemství)
  README.md
  scripts/dev.mjs
  shared/src/
    types.ts              # Project, TerminalSession, RunConfig, GitStatus, …
    protocol.ts           # zod schémata REST payloadů a WS zpráv
    errors.ts             # kódy chyb (SESSION_NOT_FOUND, PATH_OUTSIDE_ROOT, REVISION_CONFLICT, …)
    paths.ts              # čisté funkce normalizace relativních cest (sdílené, testované)
  server/src/
    index.ts              # bootstrap, graceful shutdown (NEukončuje tmux)
    config.ts             # načtení/validace/migrace config.json
    state-store.ts        # atomické JSON soubory (write tmp + fsync + rename), schemaVersion
    security/
      host-origin.ts      # allowlist Host/Origin, Sec-Fetch-Site
      auth.ts             # bootstrap token, session cookie, WS tickety
      csp.ts              # hlavičky
    routes/               # health, projects, files, search, terminals, runs, git, agents, settings
    websocket/
      upgrade.ts          # společná autorizace handshaku
      terminal-socket.ts  # /ws/terminal/:id
      events-socket.ts    # /ws/events
    services/
      project-service.ts
      path-guard.ts       # kanonizace + kontrola kořene + symlinky
      file-service.ts
      watcher-service.ts
      search-service.ts
      tmux.ts             # nízkoúrovňové příkazy tmux (execFile, pole argumentů)
      terminal-manager.ts # relace, attach přes node-pty, role writer/observer
      run-manager.ts
      process-tree.ts     # /proc průchod potomků pro Stop
      git-service.ts
      agent-manager.ts
      output-log.ts       # ring buffer logů pro panel Výstup, redakce
  client/
    index.html
    vite.config.ts
    src/
      main.ts
      app/                # App shell, layout, splittery, klávesové zkratky
      components/         # Button, Modal, ContextMenu, Tree, Tabs, Toast, …
      features/
        projects/ explorer/ editor/ terminal/ preview/ git/ agents/ search/ problems/ output/ settings/ statusbar/
      services/
        api.ts            # fetch wrapper (hlavička X-WSL-Studio, zod parse odpovědí)
        events.ts         # /ws/events klient + reconnect + resync
        terminal-conn.ts  # WS relace terminálu, backoff, flow control
        storage.ts        # localStorage s verzemi
      styles/
  tests/
    unit/ integration/ e2e/
    fixtures/             # generátory dočasných projektů a git repozitářů
  examples/
    three-terrain/        # samostatný Vite+TS(+Three.js) projekt pro preview, vlastní package.json, mimo workspaces
  docs/
    architecture.md
    navrh-implementace.md (tento dokument)
    acceptance.md         # checklist s označením: auto test / ruční ověření / neověřeno
    WSL-Studio-vizualizace.png
```

---

## 5. Funkční požadavky – implementace bod po bodu

### 5.1 Projekty a horní lišta

**Konfigurace kořenů** (`~/.config/wsl-studio/config.json`, edituje uživatel v souboru):

```json
{ "schemaVersion": 1, "projectRoots": ["~/projekty", "~/projects"], "port": 4170, "shell": "/bin/bash", … }
```

Při prvním startu se vytvoří výchozí konfigurace jen s existujícími z `~/projects`/`~/projekty`; UI kořeny zobrazuje read-only s cestou ke konfiguračnímu souboru.

**Registrace projektu**

1. UI „Přidat projekt“ → `GET /api/roots` a `GET /api/roots/:rootIndex/browse?path=` vrací **jen podadresáře** (ne soubory), s příznaky `hasPackageJson`, `isGitRepo`.
2. `POST /api/projects { rootIndex, path }` → server: `realpath`, ověří, že je uvnitř některého kanonického kořene, že je to adresář a že už není registrován (stejná kanonická cesta). Klient nikdy neposílá absolutní cestu.
3. Projekt: `{ id: nanoid(12), name: basename, root, createdAt, lastOpenedAt }` → `projects.json`. ID je stabilní, náhodné, nesouvisí s cestou.
4. `DELETE /api/projects/:id` odebere registraci. Pokud má projekt živé relace, UI se zeptá: „ponechat běžet (zůstanou v seznamu jako relace neregistrovaného projektu)“ / „ukončit relace“. Soubory se nikdy nemažou.

**Otevření projektu** (klient): nastaví `activeProject`, přihlásí se k událostem projektu (`subscribe` na `/ws/events`), načte kořen stromu, Git status, seznam relací, run konfigurace a obnoví layout/záložky z localStorage.

**Přepnutí projektu**: odhlásí odběr událostí → server po 30 s bez odběratelů zavře watcher; tmux relace běží dál. Monaco modely předchozího projektu zůstávají v paměti (neuložené buffery se neztratí, §5.3). SessionList má přepínač „jen tento projekt / všechny“ – relace cizích projektů mají štítek s názvem projektu. TopBar ukazuje „+2 úlohy běží v jiných projektech“, aby nic neběželo skrytě.

**Run menu** – `GET /api/projects/:id/scripts` načte `scripts` z `package.json` (max 1 MB, validace JSON). Projekt bez `package.json` → menu „Žádné skripty“, vlastní příkazy později.

### 5.2 Explorer

**API** `GET /api/projects/:id/tree?path=src` → `{ entries: [{ name, type: 'file'|'dir'|'symlink', size, mtimeMs, ignored }], truncated }`.

- Líné načítání: jen rozbalené složky. Řazení: složky první, pak `Intl.Collator('cs', { numeric: true, sensitivity: 'base' })`.
- Limit 5 000 položek na adresář (`truncated: true` + hláška).
- Ignorování: výchozí `.git`, `node_modules`, `dist`, `build`, `.cache`, `coverage`, `.next`, `.turbo` (nastavitelné, `picomatch`). Režim „skrýt“ nebo „zobrazit šedě, ale nerozbalovat automaticky“. `.git` se **nikdy** neotevírá jako běžné soubory (path guard ho odmítá pro zápis).
- Symlinky: zobrazeny s ikonou odkazu; MVP: otevření jen pokud cíl leží uvnitř kořene, CRUD nad symlinkem odmítnut (`SYMLINK_NOT_SUPPORTED`).

**CRUD** – `POST/PATCH/DELETE /api/projects/:id/entries`:

- vytvoření: `{ path, kind: 'file'|'dir' }`, selže, pokud existuje (`fs.open(..., 'wx')`, `mkdir` bez `recursive`)
- přejmenování/přesun: `{ from, to }` – kontrola, že cíl neexistuje, `fs.rename`; přesun drag&drop ve stromu
- smazání: `{ path, confirm: true }` – UI modal ukazuje relativní cestu a u složky počet položek (spočítá server s limitem); `fs.rm({ recursive })`. Koš (freedesktop Trash) jako pozdější vylepšení – viz otevřené otázky.
- kontextové menu: Nový soubor/složka, Přejmenovat (F2), Smazat (Del), Kopírovat relativní cestu, Kopírovat absolutní cestu (server ji zná – zobrazení je OK, jen se nesmí přijímat jako vstup), Otevřít v terminálu (nová relace s `cwd` = složka), Zobrazit v Gitu.

**Typy souborů** – server při čtení detekuje: obrázek (podle přípony + magic bytes) → `ImageViewer` přes `GET /api/projects/:id/raw?path=`; binární (NUL v prvních 8 KB nebo neplatné UTF-8) → `BinaryNotice` bez možnosti editace; velký (> 5 MB, nastavitelné) → `TooLargeNotice`. Klient nikdy nevytvoří editovatelný model pro binární obsah, takže nemůže omylem zapsat text.

`/raw` odpovídá s `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox` a pro neobrázky `Content-Disposition: attachment` – SVG se skripty tak nikdy neběží v originu IDE.

**Watcher** (`watcher-service.ts`)

- chokidar v4, jeden watcher na *odebíraný* projekt, ref-count odběratelů, zavření po 30 s bez odběru.
- `ignored` = funkce s ignorovacími vzory → změny v `node_modules` vůbec nevznikají.
- Zvlášť sledovat `.git/HEAD`, `.git/index`, `.git/refs/**` (hloubka omezená) → jen signál `git-changed`.
- Agregace: 150 ms debounce, dávka `{ type: 'fs', projectId, seq, changes: [{ path, kind: 'add'|'change'|'unlink'|'addDir'|'unlinkDir' }] }`; při > 500 změnách v dávce → `{ type: 'fs-resync', projectId }` a klient znovu načte rozbalené složky a stav otevřených souborů.
- `/mnt/c/...`: inotify nevidí změny provedené z Windows → pro cesty na `drvfs` automaticky `usePolling` (interval 1,5 s) s upozorněním v UI.
- `ENOSPC` (vyčerpané watches) → degradovaný režim: sledovat jen rozbalené složky a otevřené soubory + upozornění.
- Klient při `fs` událostech: aktualizuje strom jen pro načtené složky; pro otevřené soubory spustí logiku externí změny (§5.3).

**Indikátory** – Git dekorace (A/M/D/U/C, barva + písmeno) z posledního Git statusu, propagace „obsahuje změny“ na rodičovské složky; tečka u otevřených souborů; ikony podle přípony (malá mapa přípona → lucide ikona + barva).

**Hledání** (levý panel 🔍)

- názvy souborů: `rg --files` (respektuje `.gitignore` + vlastní ignore) → fuzzy filtr na serveru, max 200 výsledků; fallback bez `rg`: vlastní průchod FS s limitem.
- obsah (v1): `spawn('rg', ['--json', '--max-count', '50', '--max-filesize', '2M', '-F' | '-e', query, '--', '.'], { cwd: root, shell: false })`, max 1 000 shod, timeout 10 s, zrušení předchozího hledání při novém dotazu (AbortController + kill). Volby: regex, case, celé slovo, include/exclude glob.
- Bez nainstalovaného `rg` → obsahové hledání disabled s hláškou „nainstaluj `ripgrep`: `sudo apt install ripgrep`“.

### 5.3 Monaco Editor

**Integrace** – ESM `monaco-editor`, workery přes Vite `?worker` importy (`editor`, `ts`, `json`, `css`, `html`) a `self.MonacoEnvironment.getWorker`. Jedna instance editoru, přepínání modelů (`setModel` + `restoreViewState`). `automaticLayout: false`, layout řídí `ResizeObserver`.

**Modely** – URI `file:///wsls/<projectId>/<relativní/cesta>` (schéma `file` kvůli TS workeru – relativní importy mezi otevřenými soubory pak fungují). Ke každému modelu klientský záznam:

```ts
interface OpenFile {
  projectId: string; path: string;
  baseRevision: string;          // revize disku, ze které buffer vychází
  savedAltVersionId: number;     // model.getAlternativeVersionId() při posledním uložení
  conflict?: { diskRevision: string; diskContent: string };
  eol: 'LF' | 'CRLF'; bom: boolean;
}
// dirty = model.getAlternativeVersionId() !== savedAltVersionId  (undo zpět do uloženého stavu = čistý)
```

**Jazyky** – podle přípony/názvu: TS/TSX, JS/JSX/MJS/CJS, JSON/JSONC, HTML, CSS/SCSS/LESS, Markdown, YAML, shell (`.sh`, `.bashrc`, `Dockerfile`…). Vše je v Monaco basic-languages. Formátování: providery Monaca (TS/JS/JSON/CSS/HTML); pro ostatní příkaz „Formátovat“ disabled.

**Čtení** – `GET /api/projects/:id/file?path=` → `{ content, revision, size, mtimeMs, eol, bom, encoding: 'utf-8' }`, kde `revision = sha256(bytes)` (base64url, prvních 22 znaků). Hash místo mtime: mtime má na `drvfs` hrubé rozlišení a nespolehlivé chování.

**Uložení** – `Ctrl+S` → `PUT /api/projects/:id/file { path, content, expectedRevision }`:

1. serializace zápisů per soubor (mutex v procesu)
2. přečíst aktuální bajty → hash ≠ `expectedRevision` → `409 REVISION_CONFLICT { currentRevision }`
3. jinak atomický zápis: dočasný soubor ve stejném adresáři (`.<name>.wsls-<rand>.tmp`), `chmod` na původní mode, `fsync`, `rename` → nová revize v odpovědi
4. server si zapamatuje „vlastní zápis“ (cesta + revize) → následná watcher událost se pro editor ignoruje (strom/Git se aktualizují normálně)

Zbývající riziko: zápis jiného procesu v mezeře mezi krokem 2 a 3 (jednotky ms) – zdokumentovat jako známé omezení.

**Autosave** – výchozí vypnutý; volba „po 1 s nečinnosti“ / „při ztrátě fokusu“. Autosave nikdy neřeší konflikt – při 409 se pro soubor zastaví a ukáže banner.

**Externí změna** (watcher `change` pro otevřený soubor → klient načte novou revizi):

- čistý model → `model.pushEditOperations` celé obsahu (zachová undo stack a pozici kurzoru, kde to jde), nová `baseRevision`
- dirty model → banner nad editorem: **Porovnat** (DiffEditor: vlevo disk, vpravo můj buffer, editovatelný) · **Načíst z disku** (zahodit moje změny, s potvrzením) · **Přepsat disk mou verzí** (vědomé – uloží s `expectedRevision = diskRevision`) · **Později**
- `unlink` otevřeného souboru → záložka označena „smazáno na disku“, buffer zůstane, uložení ho znovu vytvoří (s potvrzením)

**Zavření** – dirty záložka → modal „Uložit / Neukládat / Zrušit“. `beforeunload` varování, pokud existuje jakýkoli dirty buffer (v libovolném projektu).

**Rozpracované buffery a přepnutí projektu** – modely zůstávají v paměti tabu prohlížeče. Neukládám je do IndexedDB (zadání §8 vyžaduje jasnou recovery politiku); „hot exit“ s explicitním dialogem obnovy je pozdější rozšíření.

**View state** – `editor.saveViewState()` při přepnutí záložky a periodicky → localStorage (§2.4).

**IntelliSense** – fáze 1: standardní TS worker Monaca s rozumnými `compilerOptions` (`target ESNext`, `module ESNext`, `moduleResolution bundler`, `jsx react-jsx`, `allowJs`, `strict` převzato z `tsconfig.json` projektu, pokud jej server přečte a zparsuje). Ve status baru a nápovědě poctivý popisek **„IntelliSense: základní (Monaco)“**. Fáze v1+: endpoint vracející `.d.ts` balíčků z `dependencies` (omezená velikost) → `addExtraLib`. Plný LSP mimo v1.

**Stavová lišta** – `Ln, Col`, výběr, `Spaces: N`/`Tab`, `UTF-8`, `LF/CRLF`, jazyk.

### 5.4 Interaktivní terminály (nejvyšší priorita)

#### 5.4.1 tmux strategie

- Vyhrazený server: `tmux -L wsl-studio -f ~/.local/state/wsl-studio/tmux.conf …` (socket `/tmp/tmux-$UID/wsl-studio`). Nikdy nesahá na uživatelovy vlastní tmux relace.
- Vygenerovaný `tmux.conf`:

```tmux
set -g status off                 # UI má vlastní lištu
set -g prefix None                # Ctrl+B patří aplikacím v terminálu
unbind -a                         # žádné tmux zkratky
set -g escape-time 0              # vim/TUI bez zpoždění Esc
set -g history-limit 10000
set -g default-terminal "tmux-256color"
set -as terminal-features ",xterm-256color:RGB"
set -g set-clipboard on           # OSC 52 → xterm clipboard addon
set -g focus-events on
set -g mouse off                  # výběr a scroll řeší xterm
set -g window-size latest
set -ga terminal-overrides ",xterm*:smcup@:rmcup@"   # výstup odrolovaný z obrazovky jde do scrollbacku xterm
```

- Název session: `wsls_<id>` (`id` = nanoid s abecedou `[a-z0-9]`), nikdy z názvu projektu. Cílení vždy přes exact match `-t =wsls_<id>`.
- Metadata **přímo v tmux** (uživatelské volby): `@wsls_id`, `@wsls_project`, `@wsls_kind`, `@wsls_name`, `@wsls_profile` → po restartu backendu lze relace rekonstruovat i bez stavového souboru. `sessions.json` je sekundární (název, pořadí, čas vytvoření).
- Vytvoření (vše `execFile('tmux', [...])`, žádný shell):

```text
tmux -L wsl-studio -f <conf> new-session -d -s wsls_<id> -c <projectRoot> -x <cols> -y <rows> \
     -e TERM_PROGRAM=wsl-studio -- <shell> -l
tmux -L wsl-studio set-option -t =wsls_<id> @wsls_id <id> ; … další @volby
# run/agent relace navíc:  set-option -t … remain-on-exit on
```

- **Prostředí**: tmux server zdědí env procesu, který ho poprvé spustí. Backend proto tmux spouští se **sanitizovaným env**: odstraní `npm_*`, `INIT_CWD`, `NODE_ENV`, `NODE_OPTIONS`, `VITE_*`, `WSL_STUDIO_*`, `PORT`, cokoli s auth tajemstvím IDE. Shell je login shell → načte `.profile`/`.bashrc` (nvm, PATH s `~/.local/bin`).
- **Spouštění příkazů** (run/agent) bez skládání shellového řetězce:
  `[shell, '-lic', 'exec "$0" "$@"', 'npm', 'run', scriptName]` – argumenty jdou jako `$0 $@`, interaktivní+login shell zajistí stejné PATH jako v běžném terminálu (nvm se v `.bashrc` typicky inicializuje až za guardem `case $- in *i*`).
- **Přežití restartu backendu**: tmux server je samostatný démon (`setsid`), Ctrl+C na `npm run dev`/`npm start` ho nezabije. Pozor u provozu jako `systemd --user` služba: nastavit `KillMode=process`, jinak systemd zabije celou cgroup včetně tmux serveru – zdokumentovat v README.
- **Detach vs terminate**: detach = ukončení PTY klienta (`pty.kill('SIGHUP')`), session žije. Terminate = `tmux kill-session -t =wsls_<id>` (SIGHUP procesům v panelu), až po potvrzení v UI.

#### 5.4.2 Připojení klienta (node-pty)

```ts
pty.spawn('tmux', ['-L', 'wsl-studio', 'attach-session', '-t', `=${tmuxName}`,
                   ...(role === 'observer' ? ['-f', 'read-only,ignore-size'] : [])],
          { name: 'xterm-256color', cols, rows, cwd: projectRoot, env: sanitizedEnv });
```

- **Role**: první připojení k relaci = `writer`, další = `observer` (read-only, jeho velikost tmux ignoruje → řešení konfliktu resize). UI observeru ukazuje lištu „Pouze sledování – [Převzít vstup]“. Převzetí = `{ type: 'takeover' }` → server znovu připojí oba PTY klienty s prohozenými rolemi (reattach je levný, tmux překreslí obrazovku). Vstup a resize od observera server zahodí i nezávisle na tmux.
- Výstup PTY → spojování do bloků (max 5 ms nebo 32 KB) → binární WS rámec.
- **Flow control**: klient po zpracování bloku (`term.write(data, cb)`) posílá `{ type: 'ack', bytes }` (agregovaně po ~64 KB). Server drží `unacked`; > 2 MB → `pty.pause()`, < 512 KB → `pty.resume()`. Pozastavení čte z tmux klienta, nikoli z aplikace – tmux si pomalého klienta obslouží sám, aplikace v relaci se nezablokuje. Pokud `ws.bufferedAmount` přesto přeroste 8 MB → řízené odpojení s chybou `SLOW_CLIENT` (relace běží dál).
- Limity: `maxPayload` 128 KB na příchozí WS zprávu, `input.data` max 64 KB (větší vložení klient rozdělí), resize `cols 1–500`, `rows 1–200`, max 4 WS klienti na relaci, max 20 relací na projekt a 60 celkem (konfigurovatelné).

#### 5.4.3 Klient (xterm.js)

- Addony: fit, unicode11 (`term.unicode.activeVersion = '11'`), web-links (otevírá v nové kartě s `noopener`), clipboard (OSC 52), webgl s fallbackem.
- `ResizeObserver` → `fit()` → debounce 50 ms → `{ type: 'resize', cols, rows }` jen při skutečné změně.
- **Klávesy**: `attachCustomKeyEventHandler` – `Ctrl+C` s aktivním výběrem = kopírovat, bez výběru = `^C` do PTY; `Ctrl+Shift+C/V` kopírovat/vložit; `Ctrl+V` → vložení přes clipboard API (localhost je secure context). Zkratky IDE (`Ctrl+S`, `Ctrl+P`) mají v terminálu nízkou prioritu – terminál je dostává jako běžné klávesy (konfigurovatelný seznam výjimek).
- **Omezení prohlížeče**: `Ctrl+W`, `Ctrl+T`, `Ctrl+N` si Chrome rezervuje (nano `Ctrl+W` = hledání by zavřelo kartu). Mitigace: `beforeunload` potvrzení; doporučení spouštět IDE jako nainstalovanou PWA / `--app` okno a ověřit, které zkratky tam projdou – **nutné ruční ověření**, uvedeno v README jako známé omezení.
- Výstup jen přes `term.write` – nikdy do HTML.

#### 5.4.4 Reconnect

- Stav spojení na úrovni relace: `connecting → attached → reconnecting(n) → failed`. Backoff 500 ms × 2^n, strop 10 s, jitter ±20 %, po 10 pokusech `failed` s tlačítkem „Zkusit znovu“.
- Během výpadku: overlay „Odpojeno – znovu připojuji (3)…“, `term.options.disableStdin = true`, **vstup se nikam nefrontuje** → po reconnectu se nic neodešle znovu (akceptační kritérium).
- Po reconnectu: nový attach, tmux překreslí obrazovku. Volitelně „Načíst historii“ → `capture-pane -p -e -J -S -2000` (omezeně; zdokumentováno, že nemusí přesně odpovídat původnímu scrollbacku).
- `SESSION_NOT_FOUND` při reconnectu → relace označena `exited`/`unavailable`, žádné další pokusy.

#### 5.4.5 Stavy a obnova po startu backendu

Stav relace = kombinace skutečných faktů (nic se nesimuluje):

| Stav | Podmínka |
|---|---|
| `attached` | tmux session existuje a backend má ≥ 1 připojeného WS klienta |
| `detached` | session existuje, žádný klient |
| `exited` | session neexistuje (nebo u run/agent `pane_dead=1` – s `pane_dead_status` = exit code) |
| `unavailable` | nelze ověřit: tmux není nainstalován, tmux server neodpovídá, chyba spuštění |

Při startu: `tmux -L wsl-studio list-sessions -F '#{session_name}\t#{@wsls_id}\t#{@wsls_project}\t#{@wsls_kind}\t#{session_created}\t#{session_activity}'` → sloučení se `sessions.json`: v obou = `detached`; jen v metadatech = `exited`; jen v tmux (s naším `@wsls_id`) = import jako `detached`. Chybějící tmux server ≠ chyba (= žádné relace).

#### 5.4.6 API a protokol terminálu

- `GET /api/projects/:id/terminals`, `POST … { name?, kind: 'shell', cwd? }`
- `PATCH /api/terminals/:id { name }`, `DELETE /api/terminals/:id` (terminate; vyžaduje `{ confirm: true }`)
- `WS /ws/terminal/:id?ticket=…&cols=…&rows=…`

```ts
// klient → server (text JSON)
{ type: 'input', data: string }       // ≤ 64 KB
{ type: 'resize', cols, rows }
{ type: 'ack', bytes }
{ type: 'takeover' }
{ type: 'detach' }
// server → klient
<binary>                               // výstup PTY (UTF-8 bajty)
{ type: 'status', state: 'attached', role: 'writer'|'observer' }
{ type: 'exit', code: number | null }   // relace skončila
{ type: 'error', code: 'SESSION_NOT_FOUND'|'SLOW_CLIENT'|…, message }
```

### 5.5 Run manager a live preview

**Run konfigurace** (`runs.json` ve stavovém adresáři, per projekt):

```ts
interface RunConfig {
  id: string; projectId: string; name: string;
  script: string;                 // musí existovat v package.json v okamžiku spuštění
  args?: string[];                // volitelné, validované (např. ["--port","5173","--strictPort"])
  previewPort?: number;           // 1024–65535, ne port IDE
  previewPath?: string;           // "/" výchozí
  readyTimeoutMs?: number;        // výchozí 60 000
}
```

Pro skript bez konfigurace se vytvoří implicitní (bez preview). Port pro preview je **zdroj pravdy z konfigurace**; detekce `Local: http://localhost:NNNN` z logu jen nabídne „Použít port 5173 pro náhled?“ a varuje při nesouladu s konfigurací.

**Spuštění** `POST /api/projects/:id/runs { configId }`:

1. ověřit skript v `package.json`, správce balíčků podle lockfile (MVP: npm; pnpm/yarn/bun → hláška „zatím nepodporováno“, nebo spuštění přes odpovídající binárku, pokud existuje – v1)
2. pokud `previewPort` už naslouchá → varování „port obsazen jiným procesem“ (nic se nezabíjí), uživatel rozhodne
3. tmux relace `kind: 'run'`, `remain-on-exit on`, příkaz `[shell, '-lic', 'exec "$0" "$@"', 'npm', 'run', script, '--', ...args]`
4. stav `starting` → proces běží → `running`; paralelně readiness check: TCP connect + `GET http://127.0.0.1:<port><path>` každých 500 ms do `readyTimeoutMs` → příznak `ready` (UI: „běží, čeká na port…“ vs „připraveno“)
5. sledování konce: každou 1 s `list-panes -F '#{pane_dead} #{pane_dead_status} #{pane_pid}'` jen pro run/agent relace → `stopped` (kód 0 nebo po Stop) / `failed` (nenulový kód, nebo „neready“ po timeoutu = varování, ne fail)

Jedna běžící instance na konfiguraci; opětovné „Spustit“ nabídne restart.

**Stop** `POST /api/runs/:id/stop`:

1. `tmux send-keys -t =wsls_<id> C-c` (skutečné Ctrl+C → SIGINT foreground procesní skupině TTY)
2. čekat až 5 s na `pane_dead`
3. pokud ne: strom potomků `pane_pid` z `/proc/*/stat` (ppid) → `SIGTERM` jen těmto PID, dalších 5 s
4. pokud ne: `SIGKILL` stejnému identifikovanému stromu
5. relace zůstane jako `stopped` s logem (lze zavřít); **nikdy** `pkill node`/`killall`

**Log** = terminál dané run relace (živý, s barvami; lze se do něj i interaktivně připojit). Panel Výstup dostává události životního cyklu (spuštěno, ready, ukončeno s kódem, varování portu).

**Preview panel**

- `<iframe src="http://localhost:<port><path>" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads allow-pointer-lock" allow="fullscreen; clipboard-write" referrerpolicy="no-referrer">`. `allow-same-origin` je zde bezpečné, protože origin preview (jiný port) ≠ origin IDE; bez něj by nefungoval HMR/localStorage aplikace. **Ne** `allow-top-navigation`.
- URL lze navigovat jen na `http://localhost|127.0.0.1:<port>` z povolených preview portů (konfigurace), nikdy na port IDE.
- Toolbar: URL, refresh (znovu nastavit `src`), otevřít v nové kartě (`window.open(url, '_blank', 'noopener,noreferrer')`), maximalizace (layout), velikost viewportu (presety 375×667, 768×1024, 1280×800, volná; škálování přes CSS transform).
- **Nelze vložit**: rodič zjistit `X-Frame-Options` nedokáže, proto backend (jen pro loopback a povolené porty – žádné SSRF) udělá `GET` a zkontroluje `X-Frame-Options` / CSP `frame-ancestors`; při blokaci panel ukáže „Stránku nelze vložit – Otevřít v nové kartě“. Ochrany cílové stránky se nikdy nevypínají.
- HMR: Vite cílového projektu má vlastní WS na svém originu → funguje nativně; uložení v Monacu zapíše na disk → Vite to detekuje. Ověří E2E test.

**5.5.7 Statistiky 3D (volitelné)** – dobrovolný „bridge“ v cílovém projektu (ukázka v `examples/three-terrain/src/wsl-studio-bridge.ts`):

```ts
// aplikace → IDE
window.parent.postMessage({ source: 'wsl-studio-bridge', v: 1, type: 'hello', capabilities: ['stats','camera'] }, IDE_ORIGIN);
window.parent.postMessage({ source: 'wsl-studio-bridge', v: 1, type: 'stats', fps, triangles, drawCalls }, IDE_ORIGIN);
// IDE → aplikace (jen pokud capability 'camera')
iframe.contentWindow.postMessage({ source: 'wsl-studio', v: 1, type: 'camera', action: 'reset'|'orbit'|'pan'|'fit' }, previewOrigin);
```

IDE přijímá jen zprávy s `event.origin === previewOrigin` **a** `event.source === iframe.contentWindow`, validace zod, rate limit 20/s. Overlay a nástroje kamery se zobrazí až po `hello`; jinak nic (žádná fiktivní čísla). `IDE_ORIGIN` předá IDE do iframe přes URL hash (`#wsls-origin=…`), adapter ho nemusí znát předem.

### 5.6 Git panel (v1)

**Wrapper** – `runGit(repoCwd, args, { stdin?, timeoutMs })` = `spawn('git', ['-c','core.quotepath=off','-c','color.ui=false', ...args], { shell: false })`, env: `GIT_TERMINAL_PROMPT=0`, `GIT_LITERAL_PATHSPECS=1` (názvy s `*`, `:` atd.), `GIT_PAGER=cat`, `LC_ALL=C.UTF-8`, `GIT_SSH_COMMAND='ssh -o BatchMode=yes'` pro síťové operace, `GIT_OPTIONAL_LOCKS=0` pro `status` (nekonkuruje agentům o `index.lock`). Max výstup 10 MB, timeout. Cesty vždy za `--`. Mutační operace v repozitáři serializovány frontou.

**Repo vs projekt** – projekt může být podadresář repozitáře: `git rev-parse --show-toplevel --show-prefix` → mapování cest repo ↔ projekt.

**Status** – `git status --porcelain=v2 --branch -z` → parser (unit testy): `# branch.head/upstream/ab`, `1` (změny), `2` (přejmenování), `u` (konflikty), `?` (untracked). Výsledek: `{ branch, upstream, ahead, behind, staged[], unstaged[], untracked[], conflicted[] }`. Refresh: po `git-changed`/`fs` událostech (debounce 300 ms), po operacích, ručně.

**Diff** – `GET /git/diff?path=&mode=staged|unstaged|untracked` vrací dva texty pro Monaco DiffEditor (ne patch):

| Režim | original | modified |
|---|---|---|
| unstaged | `git show :<path>` (index) | pracovní soubor |
| staged | `git show HEAD:<path>` (nebo prázdné u nového) | `git show :<path>` |
| untracked | prázdné | pracovní soubor |
| smazaný | index/HEAD | prázdné |

Binární (`git diff --numstat` → `-\t-`) nebo > 2 MB → jen označit.

**Operace** – stage `git add -- <paths>`; unstage `git restore --staged -- <paths>` (bez HEAD: `git rm --cached -- <paths>`); commit `git commit -F -` se zprávou přes stdin (neprázdná po trim), výstup hooků zobrazen; pull `git pull --ff-only`, push (bez upstream nabídne `push -u origin <branch>`), fetch – vše s potvrzením nebo zřetelnou indikací průběhu. Chyba autentizace → „Vyžaduje přihlášení – [Otevřít terminál]“ (nová relace s předvyplněným příkazem, který uživatel sám potvrdí Enterem). Přepnutí/založení větve `git switch [-c]` – varování, pokud jsou v IDE neuložené buffery. Discard/reset/force-push se v v1 **neimplementují** (po v1 doplněno: zahodit změny s košem IDE, stash a „srovnat s remote“ – viz README a `architecture.md`; force push zůstává vynechaný). Nic se necommituje ani nepushuje automaticky.

**UI** – plný Git panel (rail) + GitMini ve spodní záložce dle mockupu; zaškrtávátka = stage/unstage; „Commit (n)“ = počet staged.

### 5.7 AI agenti (v1)

**Profily** – pouze v `config.json` (API/UI je neumí vytvořit ani změnit → žádný skrytý univerzální exec):

```json
"agentProfiles": [
  { "id": "codex",  "label": "Codex",       "command": "codex",  "args": [], "versionArgs": ["--version"], "interruptKeys": ["Escape"] },
  { "id": "claude", "label": "Claude Code", "command": "claude", "args": [], "versionArgs": ["--version"], "interruptKeys": ["Escape"] }
]
```

**Dostupnost** – `[shell, '-lic', 'command -v "$0" && "$0" "$@"', command, ...versionArgs]` (timeout 5 s, cache 60 s) → `available + verze` / `nenainstalováno` (Codex v tomto prostředí) / `chyba`.

**Spuštění** `POST /api/projects/:id/agents { profileId, name? }` → tmux relace `kind: 'agent'`, `remain-on-exit on`, `@wsls_profile`, příkaz `[shell, '-lic', 'exec "$0" "$@"', command, ...args]`, cwd = kořen projektu. Přihlášení a konfigurace CLI se používají standardně z `~` – IDE nic nekopíruje ani nečte.

**Panel** – seznam agentních relací: profil, název, projekt, cwd, **poslední aktivita = `#{session_activity}` z tmux** (skutečný čas posledního výstupu), stav (`běží / odpojeno / skončilo (kód) / nedostupné`). Akce: otevřít (terminál ve spodním panelu nebo maximalizovaný), odpojit, znovu připojit, přerušit (odešle klávesy z `interruptKeys` profilu – pro Claude Code i Codex je to Esc, nikoli Ctrl+C, které by CLI ukončilo; popisek „Odeslat Esc“), ukončit (potvrzení → `kill-session`). **Pauza se neimplementuje** (SIGSTOP by zmrazil TUI bez záruk).

**Změny** – sekce „Změny v projektu“ z watcheru a Git statusu, bez atribuce konkrétnímu agentovi. Při více agentech v jednom projektu upozornění „sdílí pracovní strom“. Strukturované stavy (hooks Claude Code, `codex exec --json`) a Git worktrees jsou pozdější rozšíření.

### 5.8 Problémy, Výstup, stavová lišta, nastavení

- **Problémy** – `monaco.editor.onDidChangeMarkers` → seznam (soubor, řádek, závažnost, zpráva), klik → otevře soubor a `revealLineInCenter`. Badge = skutečný počet. Pozdější: úloha `tsc --noEmit` s parsováním výstupu.
- **Výstup** – serverový ring buffer (2 000 záznamů/zdroj) z pino loggeru + událostí run/git/agent → `/ws/events`. Záznam `{ ts, level, source, message }`. Redakce: `authorization`, `cookie`, `set-cookie`, query `ticket`/`token`, env proměnné se nikdy nelogují. Terminálový stream se do logů neukládá.
- **Ladění** – disabled záložka s vysvětlením.
- **Stavová lišta** – větev, ahead/behind, fetch, `WSL: Ubuntu-24.04` (z `WSL_DISTRO_NAME`/`/etc/os-release`), `Node (backend) v24.x`, TypeScript/Vite verze z `node_modules/<pkg>/package.json` projektu (jen pokud existují), pozice, odsazení, kódování, EOL, jazyk, stav spojení, notifikace.
- **Nastavení** (`GET/PUT /api/settings` + klientské preference):

| Nastavení | Kde | Editovatelné z UI |
|---|---|---|
| projektové kořeny, port, IPv6 loopback, profily agentů | `config.json` | ne (jen zobrazení + cesta k souboru) |
| shell | `config.json` | ano, jen z `/etc/shells` |
| limity relací, max velikost souboru, výsledků hledání | `config.json` | ano, v povolených mezích |
| ignorované vzory, run konfigurace, preview porty | `state/` | ano (validace) |
| font/velikost editoru a terminálu, autosave, layout | localStorage | ano |

---

## 6. API a protokol

- Všechny payloady definovány zod schématy v `shared/src/protocol.ts`; server je validuje (Fastify `preValidation` hook se zod), klient parsuje odpovědi.
- Projektové operace: `projectId` + relativní POSIX cesta; absolutní cesty z klienta se odmítají.
- Jednotný formát chyb: `{ error: { code: 'PATH_OUTSIDE_ROOT', message: 'Cesta je mimo projekt.', details? } }` s odpovídajícím HTTP kódem (400/401/403/404/409/413/422/429/500/503).

Endpointy ze zadání §6 doplněné o:

| Metoda | Endpoint | Účel |
|---|---|---|
| POST | `/api/auth/bootstrap` | výměna bootstrap tokenu za session cookie |
| POST | `/api/auth/logout` | zneplatnění session |
| GET | `/api/session` | ověření přihlášení (pro UI) |
| POST | `/api/ws-ticket` | jednorázový ticket pro WS (30 s) |
| GET | `/api/roots`, `/api/roots/:i/browse?path=` | výběr adresáře projektu |
| GET | `/api/projects/:id/raw?path=` | obrázky (bezpečné hlavičky) |
| GET/POST/PATCH/DELETE | `/api/projects/:id/run-configs` | správa run konfigurací |
| GET | `/api/projects/:id/runs` | stav úloh |
| POST | `/api/projects/:id/git/{fetch,pull,push,switch}` | síťové a větvové operace |
| GET | `/api/agents/profiles` | profily + dostupnost |
| POST | `/api/agents/:id/interrupt` | odeslání interrupt kláves |
| GET | `/healthz` | neautorizovaný minimální `{ ok: true }` (bez detailů) |

**`/ws/events`** – jedno spojení na tab:

```ts
// klient → server
{ type: 'subscribe', projectId } | { type: 'unsubscribe', projectId }
// server → klient (každá zpráva má rostoucí seq)
{ type: 'fs', projectId, seq, changes: [...] }
{ type: 'fs-resync', projectId, seq }
{ type: 'git-changed', projectId, seq }            // jen signál → klient si stáhne status
{ type: 'session', seq, session: TerminalSession }  // změna stavu relace
{ type: 'run', seq, run: RunState }
{ type: 'log', seq, entry }
{ type: 'health', seq, health }
```

Recovery: díra v `seq` nebo reconnect → klient udělá plný refetch (strom rozbalených složek, Git status, relace, runy). Server nedrží historii událostí.

---

## 7. Bezpečnost

### 7.1 Model hrozeb

- **V rozsahu**: webové stránky v prohlížeči (cizí weby, **i preview cílového projektu na jiném localhost portu**, které je same-site), DNS rebinding, CSRF, cross-site WebSocket hijacking, path traversal, injekce do příkazů, únik tajemství do logů/frontendu, přístup z LAN.
- **Mimo rozsah**: jiné procesy téhož Linux uživatele (mohou číst `~/.local/state` i ovládat tmux přímo), agenti s právy uživatele (vlastní sandbox CLI), zlomyslný kód v *důvěryhodném* projektu běžící v jeho dev serveru (může ale zkoušet útočit na IDE přes prohlížeč – to v rozsahu je).

### 7.2 Vrstvy ochrany

1. **Bind** pouze `127.0.0.1` (+ volitelně `::1`); nebezpečné hodnoty odmítnuty validací konfigurace.
2. **Host allowlist** (každý HTTP i WS požadavek): `localhost:<port>`, `127.0.0.1:<port>` (v dev i `localhost:5173`). Jiný Host → `421/403` → ochrana proti DNS rebindingu.
3. **Autentizace**
   - Při startu server vygeneruje bootstrap token (32 B, base64url), platnost 10 min, jednorázový; vypíše `http://localhost:4170/#token=…` do konzole a uloží do `~/.local/state/wsl-studio/bootstrap-url` (`0600`). Token je ve **fragmentu** → neodchází v requestu, není v access logu ani v Refereru.
   - SPA si token vezme z `location.hash`, smaže ho (`history.replaceState`) a pošle `POST /api/auth/bootstrap`. Server nastaví cookie `wsls_<port>=<sessionId>; HttpOnly; SameSite=Strict; Path=/; Max-Age=30 dní`.
   - Session ID náhodné 32 B; na serveru uložen jen jeho SHA-256 (`auth.json`, `0600`) → session přežije restart backendu. Nový token kdykoli: `npm run token` (vypíše novou URL, běžícímu serveru pošle požadavek přes lokální soubor/Unix socket).
   - Rate limit bootstrapu (5 pokusů/min).
4. **Origin + Sec-Fetch-Site + vlastní hlavička**
   - Mutační požadavky: přesný `Origin` z allowlistu, `Content-Type: application/json`, hlavička `X-WSL-Studio: 1`. Kombinace vynutí CORS preflight, na který server nikdy neodpoví povolením → cizí origin (včetně preview na `localhost:5173`) nemůže poslat ani „simple“ POST.
   - Všechny požadavky: pokud je přítomno `Sec-Fetch-Site` a není `same-origin`/`none` → `403`. Chrome/Edge tuto hlavičku na localhost posílají; zabrání to i čtecím útokům typu `<img src>`/`<script src>` z preview stránky.
   - Žádné CORS hlavičky, žádný wildcard.
5. **WebSocket** – handshake (`server.on('upgrade')`) ověří: Host, přesný Origin, cookie session a **jednorázový ticket** (`POST /api/ws-ticket` → 30 s, vázaný na session a cíl, např. `terminal:<id>`). Prohlížeč na WS neaplikuje CORS a cookie by se poslala i z preview originu – proto je ticket (který preview nemůže získat, protože nepřečte odpověď) druhou nezávislou bariérou. Neautorizovaný handshake → `401/403` a `socket.destroy()` ještě před upgradem.
6. **Hlavičky IDE**

```text
Content-Security-Policy: default-src 'self'; script-src 'self'; worker-src 'self' blob:;
  style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:;
  connect-src 'self'; frame-src http://localhost:* http://127.0.0.1:*;
  frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'
X-Frame-Options: DENY
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Cross-Origin-Opener-Policy: same-origin
```

`style-src 'unsafe-inline'` vyžaduje Monaco (dynamické `<style>`); `frame-src` se při startu zúží na konkrétní povolené preview porty. CSP se ověří E2E testem (Monaco workery, xterm WebGL).

7. **Path guard** (`path-guard.ts`, unit + integrační testy):
   - odmítnout: prázdné, absolutní, obsahující NUL, segment `..` (po normalizaci), délka > 4096
   - `resolved = path.join(realRoot, normalized)`; existující cíl → `realpath(resolved)` musí být `realRoot` nebo začínat `realRoot + '/'`
   - nový soubor → stejná kontrola pro `realpath(parent)`
   - zápis: `lstat` cíle – symlink → odmítnout (MVP); otevírání s `O_NOFOLLOW`
   - `.git/**` pouze read-only
   - zbytkové TOCTOU riziko (záměna rodičovské složky za symlink mezi kontrolou a operací) – zdokumentováno; v jednouživatelském modelu přijatelné
8. **Procesy** – všude `spawn/execFile` s polem argumentů, `shell: false`; jediné shellové volání je pevný řetězec `exec "$0" "$@"` s daty jako argumenty. Názvy skriptů musí existovat v `package.json`. Žádný obecný `exec` endpoint; agent profily jen z konfiguračního souboru.
9. **Tajemství** – shell env se nikdy neposílá do frontendu ani do logů; chyby z procesů se zkracují a redigují. Konfigurační a stavové soubory `0600`, adresáře `0700`. Backend odmítne start pod rootem (`process.getuid() === 0`).
10. **Limity** – velikost souborů, payloadů, počet relací, výsledků hledání, výstupních bufferů (§5.4.2), timeouty procesů.
11. **Žádná telemetrie**, žádné externí requesty z IDE.

---

## 8. Persistence a modely

```text
~/.config/wsl-studio/config.json          # uživatelská konfigurace (schemaVersion, validace, migrace)
~/.local/state/wsl-studio/
  projects.json   sessions.json   runs.json   auth.json   tmux.conf   bootstrap-url
```

- Zápis: `writeFile(tmp) → fsync → rename`, `0600`; čtení: zod validace; neznámá vyšší `schemaVersion` → start odmítnut s hláškou (nepřepisovat novější data); nižší → migrační funkce + záloha `*.bak`.
- Rozšířené entity proti zadání:

```ts
interface TerminalSession {
  id: string; projectId: string; name: string;
  kind: 'shell' | 'run' | 'agent';
  tmuxName: string; createdAt: string; lastActivityAt?: string;
  state: 'attached' | 'detached' | 'exited' | 'unavailable';
  exitCode?: number | null; profileId?: string; runConfigId?: string;
}
interface RunState {
  id: string; configId: string; projectId: string; sessionId: string;
  state: 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';
  ready: boolean; exitCode?: number | null; startedAt: string; endedAt?: string;
  previewUrl?: string;
}
```

- `Project.root` se posílá klientovi jen jako zobrazovací údaj; server ho z klienta nikdy nepřijímá.

---

## 9. Etapy implementace

Každá etapa končí spustitelnou verzí, aktualizovaným README a `docs/acceptance.md`.

| Etapa | Obsah | Výstup / ověření |
|---|---|---|
| **0 – Základ** | workspaces, TS konfigurace, `scripts/dev.mjs`, Fastify + statika, config/state store, auth (bootstrap, cookie, Host/Origin, ticket), CSP, layout shell se splittery a ukládáním, status bar s health | unit: host/origin/auth; integrace: 401/403 pro REST i WS; ruční: otevření z Windows Chrome |
| **1 – Terminál** | tmux modul, terminal manager, `/ws/terminal`, xterm, role writer/observer, flow control, reconnect, SessionList, obnova po restartu backendu | integrace s reálným tmux (izolovaný socket `wsl-studio-test-<pid>`); E2E: echo, Unicode, dva terminály, reload; ruční: vim/nano/htop, Ctrl+C, resize |
| **2 – Soubory/editor** | projekty, path guard, file API, Explorer, watcher + `/ws/events`, Monaco (záložky, uložení, revize, konflikty, view state), hledání názvů | unit: path guard (`../`, symlink, Unicode); integrace: konflikt 409; E2E: edit + Ctrl+S → ověření na disku, externí `sed` |
| **3 – Run/preview** | skripty, run konfigurace, run manager (stavy, readiness, Stop se stromem procesů), preview + toolbar, X-Frame detekce, `examples/three-terrain` + bridge | integrace: Stop ukončí jen svůj strom; E2E: `npm run dev` fixture (náhodný volný port), HMR změna se projeví v iframe — **hotovo** (panel Výstup s událostmi úloh přibyl už zde) |
| **= MVP** | etapy 0–3 + testy + bezpečnost | |
| **4 – Git** | wrapper, porcelain v2 parser, status, DiffEditor, stage/unstage/commit, fetch/pull/push/switch, dekorace Exploreru | integrace v dočasném repu s názvy `a b.ts`, `-dash.ts`, `čeština.ts` — **hotovo** (Výstup a Problémy z etapy 6 už existují; Git Mini jako samostatný sloupec v záložce Terminál nahrazuje plnohodnotná záložka Git) |
| **5 – Agenti** | profily, detekce, agentní relace, panel, interrupt/terminate, změny projektu | ruční: Claude Code interaktivně; Codex až po instalaci — **hotovo** (automaticky ověřeno s falešným CLI v integraci i E2E; detekce skutečných Claude Code 2.1.339 a Codex 0.174.0 ověřena; interaktivní práce se skutečnými CLI zbývá ručně, viz `acceptance.md` body 21–25) |
| **6 – Stabilizace** | obsahové hledání (rg), Problémy, Výstup, zátěžové testy (velký výstup, mnoho změn), UX, README, architecture.md | `yes \| head -c 500M` v terminálu → RAM backendu stabilní; 10 000 souborů změněno → `fs-resync` — **hotovo** (`npm run test:stress` s naměřenými hodnotami v `acceptance.md`; Problémy navíc z `tsc --noEmit`; Výstup s logem backendu a redakcí; E2E přepínání projektů) |
| **= v1** | etapy 0–6 | |

Pořadí dodržuje §12 zadání: první vertikální řez = layout + autentizované API + skutečný Bash terminál.

---

## 10. Akceptační kritéria → způsob ověření

| Kritérium | Automaticky | Ručně (WSL + Windows) |
|---|---|---|
| IDE v Chrome ve Windows na `localhost:4170` | – | ✔ |
| layout, splittery, obnova po reloadu | E2E | vizuální kontrola |
| odmítnutí Host/Origin a neautorizovaných REST/WS | integrace | – |
| projekt: strom, odmítnutí `../` a symlink úniku | unit + integrace | – |
| úprava `src/main.ts`, Ctrl+S, ověření na disku | E2E | ✔ přes Bash |
| externí změna `sed`, konflikt bez tichého přepsání | integrace + E2E | ✔ |
| `pwd`, `ls`, Unicode, ANSI, Tab, Ctrl+C, nano/vim | E2E (pwd/ls/Unicode/Ctrl+C) | ✔ (TUI, autocomplete) |
| dva nezávislé terminály | E2E | – |
| resize nerozbije TUI | integrace (stty size) | ✔ vim/htop |
| přežití reloadu, zavření prohlížeče, restartu backendu | integrace (restart serveru v testu) | ✔ |
| po výpadku WS se příkaz neodešle znovu | E2E (přerušení spojení) | – |
| `npm run dev`, preview, HMR | E2E s fixture | ✔ |
| Stop ukončí jen svou úlohu | integrace | – |
| preview origin nemůže na API/WS | E2E (stránka na jiném portu zkouší fetch/WS) | – |
| srozumitelné chyby (chybí tmux, node-pty, port, pád dev serveru) | integrace (PATH bez tmux, obsazený port) | node-pty build ručně |
| Git: status, diff, stage, commit, speciální názvy | integrace | – |
| Codex / Claude Code interaktivně | – | ✔ (Codex není nainstalován) |
| odpojení agenta nepřeruší relaci | integrace (dummy „agent“ = skript) | ✔ |
| nemíchání projektů | E2E (2 fixture projekty) | – |
| omezená paměť při velkém výstupu/změnách | zátěžový test | – |
| README kompletní | review | – |

Testy běží výhradně v `mkdtemp` adresářích a na odděleném tmux socketu; nikdy nad `~/projekty`.

---

## 11. Instalace a skripty

```bash
sudo apt update && sudo apt install -y build-essential python3 git tmux ripgrep
nvm install 24 && nvm use 24     # v repu .nvmrc; alpha verzi Node nepoužívat
npm ci
npm run dev        # Vite 127.0.0.1:5173 + backend 127.0.0.1:4171 (tsx watch)
npm run build      # shared + server (tsc) + client (vite build)
npm start          # backend 127.0.0.1:4170 se sestaveným UI, vypíše přihlašovací URL
npm run token      # nová jednorázová přihlašovací URL
npm test           # vitest (unit + integrace)
npm run test:e2e   # playwright (Chromium ve WSL)
npm run sessions   # výpis/ukončení relací WSL Studio (wrapper nad tmux -L wsl-studio)
```

`postinstall` kontrola: pokud `node-pty` nejde načíst, vypsat návod (Linuxový Node z nvm, `build-essential`, `npm rebuild node-pty`) – nikdy neinstalovat Windows build. Health check zobrazí v UI chybějící `tmux`, `rg`, `git`.

README bude obsahovat: instalaci, spuštění, přihlášení, konfiguraci, řešení potíží (forwarding, node-pty, inotify, `/mnt/c`, systemd `KillMode`), bezpečnostní limity a ukončení relací (`npm run sessions -- --kill-all` / `tmux -L wsl-studio kill-server`).

---

## 12. Rizika a známá omezení

| Riziko | Mitigace |
|---|---|
| Výchozí Node 27 alpha – `node-pty` build / chování | `.nvmrc` 24, `engines`, kontrola verze při startu (varování) |
| Chrome rezervuje `Ctrl+W/T/N` | PWA/app okno, `beforeunload`, dokumentace; ověřit ručně |
| scrollback přes tmux není 1:1 se xterm | `smcup@` override + volitelný `capture-pane` |
| inotify nefunguje pro změny z Windows na `/mnt/c` | polling pro drvfs + upozornění |
| konflikt `index.lock` s agenty | `GIT_OPTIONAL_LOCKS=0` pro status, fronta operací, retry s hláškou |
| TOCTOU symlinky | odmítání symlinků v CRUD, `O_NOFOLLOW`, dokumentace |
| ukončení tmux serveru systemd službou | `KillMode=process` v README |
| Monaco bundle (~ několik MB) | lokální aplikace, code-splitting workerů; přijatelné |
| CLI agentů mění chování mezi verzemi | `interruptKeys` v profilu, žádné parsování TUI |

---

## 13. Rozhodnutí (2026-12-07)

1. **UI framework** – Preact + `@preact/signals`.
2. **Mazání v Exploreru** – trvalé smazání, vždy až po potvrzovacím dialogu (bez koše).
3. **Výchozí projektové kořeny** – `~/projekty` i `~/projects` (pokud existují).
4. **Autosave** – výchozí vypnutý.
5. **Provoz** – ruční `npm start`; systemd služba ani automatické otevírání prohlížeče se nepřipravují.
