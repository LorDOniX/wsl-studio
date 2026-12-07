# WSL Studio – zadání vývoje lokálního webového IDE

**Typ dokumentu:** technické a funkční zadání pro implementaci (např. v Codexu)  
**Cílové prostředí:** Windows 11 / WSL2 (Linux), desktopový Chrome nebo Edge  
**Pracovní název:** WSL Studio  
**Stav:** návrh, dosud neimplementováno

## 1. Cíl projektu

Vytvoř lokální webové vývojové prostředí inspirované VS Code, které bude spuštěno uvnitř WSL2 a dostupné z prohlížeče ve Windows přes localhost. Uživatel bude moci v jediném okně spravovat existující projekty, upravovat skutečné soubory v Linuxu, používat plnohodnotné interaktivní terminály, spouštět vývojové servery, zobrazovat živý náhled aplikace, pracovat s Gitem a ovládat CLI agenty jako Codex a Claude Code.

Nejde o port celého VS Code ani o simulaci terminálu. Monaco slouží jako editor; všechny souborové operace a příkazy se provádějí na skutečném souborovém systému a v procesech WSL. Projekty nesmí vyžadovat přesun do virtuálního filesystemu prohlížeče.

Aplikace má fungovat jako osobní, jednouživatelské vývojové centrum. Pro první verzi není požadován cloud, Docker, WebContainers, vzdálený přístup z internetu ani vlastní AI model.

## 2. Vizuální předloha

![Vizuální návrh WSL Studio](WSL-Studio-vizualizace.png)

Přiložený obrázek je referenční mockup, nikoli screenshot existující implementace. Je-li zadání předáno Codexu, umísti obrázek do stejného adresáře jako tento Markdown. Rozložení a vzhled mají odpovídat předloze; konkrétní názvy souborů, procesy, verze nástrojů, statistiky a AI události na obrázku jsou pouze ilustrační.

### 2.1 Základní rozložení obrazovky

```text
┌───────────────────────────────────────────────────────────────────────────────┐
│ WSL Studio | Projekt ▼ | ● WSL připojeno | ▶ Run ▼ | ■ Stop | Layout | ⚙   │
├────┬──────────────────┬────────────────────────────┬──────────────────────────┤
│    │ EXPLORER         │ scene.ts | terrain.ts | +  │ LIVE PREVIEW             │
│ 📁 │ ▾ project        │                            │ localhost:5173  ↗  ↻    │
│ 🔍 │   ▾ src          │  1 import ...              │                          │
│ Git│      main.ts     │  2                         │   Běžící web / Three.js  │
│ ▶  │      scene.ts    │  3 export class ...        │                          │
│ AI │      terrain.ts  │                            │   [volitelné statistiky] │
│ ⚙  │   ▸ assets       │       Monaco Editor        │                          │
│    │   package.json   │                    minimap │                          │
├────┴──────────────────┴────────────────────────────┴──────────────────────────┤
│ TERMINAL | GIT | PROBLÉMY | VÝSTUP | LADĚNÍ (později)                           │
├───────────────────────┬─────────────────────┬───────────────┬─────────────────┤
│ Terminály           + │ bash / xterm.js     │ Git changes   │ AI agents       │
│ ● Bash                │ $ npm run dev       │ M scene.ts    │ ● Codex         │
│ ● Vite                │ VITE ready ...      │ M terrain.ts  │ ○ Claude Code   │
│ ● Codex               │                     │ [commit]      │ [+ Nový agent]  │
│ ○ Claude Code         │ ▌                   │               │                 │
├───────────────────────┴─────────────────────┴───────────────┴─────────────────┤
│ main | ↑0 ↓0 | WSL: Ubuntu | Node.js | TypeScript | Ln 16, Col 25 | UTF-8     │
└───────────────────────────────────────────────────────────────────────────────┘
```

### 2.2 Pravidla vzhledu

- Tmavé IDE, kompaktní pracovní rozhraní podobné VS Code; bez velkých marketingových karet nebo zbytečných dekorací.
- Horní lišta přibližně 48 px, levá ikonová navigace 48 px, stavová lišta 24–28 px.
- Explorer výchozí šířka 220–260 px; zbývající horní prostor rozdělit přibližně 55:45 mezi editor a náhled.
- Spodní panel přibližně 30–35 % výšky pracovního prostoru. Seznam relací, terminál, Git a agenti se podle dostupného prostoru mohou skládat či skrýt.
- Všechny hlavní panely mají měnitelnou velikost tažením splitteru. Explorer, preview i spodní panel lze skrýt a obnovit.
- Na menším desktopovém okně používat záložky nebo maximalizaci panelů; mobilní rozhraní není prioritou.
- Celá aplikace vyplní viewport. Scrollování se řeší uvnitř panelů, nikoli celé stránky.
- Doporučené barvy (návrh): pozadí `#15181C`, panely `#1B1F24`, hranice `#30353D`, text `#D5D9E0`, akcent `#8267E8`, modrá `#3278C9`, zelená `#52D38B`, varování `#E5B45E`, chyba `#E46B75`.
- UI font system/Inter, editor a terminál monospace (Consolas, Cascadia Code, případně JetBrains Mono).
- Ikony Lucide nebo podobná konzistentní sada; stav vždy vyjádřit také textem nebo symbolem, nejen barvou.
- Ukládat rozložení, viditelnost panelů, otevřené záložky, aktivní projekt a preferovaný motiv. První verze může být pouze tmavá.

## 3. Technologický stack

| Vrstva | Technologie | Účel |
|---|---|---|
| Frontend | Vite + TypeScript | Webové rozhraní |
| UI | TypeScript + CSS (případně React, pokud je již v projektu) | Panely, strom, modaly, záložky |
| Editor | `monaco-editor` | Editace, syntaxe, modely a diff |
| Terminál | `@xterm/xterm`, `@xterm/addon-fit` | Skutečné terminálové UI |
| Backend | Node.js LTS + TypeScript, Fastify nebo Express | API, procesy, správa projektů |
| Pseudoterminál | `node-pty` | Interaktivní Bash/Zsh a CLI |
| Přenos | `ws` / WebSocket | Obousměrný stream terminálu, události |
| Persistence terminálů | `tmux` | Relace nezávislé na prohlížeči |
| Soubory | `node:fs/promises`, `node:path` | Reálný filesystem WSL |
| Watcher | `chokidar` | Změny souborů mimo editor |
| Git | Git CLI (případně `simple-git`) | Status, diff, commit, větve |
| Vyhledávání | `ripgrep` (`rg`) | Rychlé hledání v projektu |
| Náhled | iframe / nové okno | Běžící lokální aplikace |
| Nastavení | lokální JSON + localStorage | Konfigurace serveru a UI |
| Testy | Vitest + Playwright | Unit, integrace a UI testy |

Preferuj minimum závislostí a modularitu. Pokud jde o nový projekt, výběr konkrétního UI frameworku zdokumentuj; není nutné zavádět React jen kvůli editoru. Three.js není závislostí samotného IDE: slouží jako demonstrační projekt a volitelný zdroj statistik náhledu.

Nevytvářej vlastní emulátor terminálu, parser TypeScriptu ani Git klienta od nuly. Verze balíčků zvol kompatibilní s používaným Node.js, ulož lockfile a popiš ověřené verze v README.

## 4. Architektura a spuštění

```mermaid
flowchart TD
  B[Chrome nebo Edge ve Windows] -->|HTTP localhost| F[Vite / frontend]
  F -->|REST + WebSocket, stejný origin| A[Node.js API ve WSL2]
  A --> P[Project service]
  P --> FS[Linux filesystem]
  P --> W[File watcher]
  A --> T[Terminal manager]
  T --> PTY[node-pty]
  PTY --> TM[tmux sessions]
  TM --> SH[Bash / Zsh / Codex / Claude Code]
  A --> R[Run manager]
  R --> DEV[Vite / další dev server]
  A --> G[Git CLI / ripgrep]
  B -->|Oddělený localhost origin| DEV
```

- Celý Node.js backend běží ve WSL2, nikoli jako Windows proces spouštějící každý příkaz přes `wsl.exe`.
- V produkčním lokálním režimu backend servíruje statický build frontendu. Příklad adresy IDE: `http://localhost:4170`.
- Při vývoji IDE lze použít frontend na `localhost:5173` a backend na `127.0.0.1:4171`; Vite proxy přesměruje `/api` a `/ws` na backend (včetně WS upgrade). Pro preview cílového projektu zvol jiný port, např. 5174, aby nevznikl konflikt.
- Všechny backendové služby naslouchají pouze na loopbacku. Ověřit přístup z Windows přes WSL localhost forwarding; při nestandardní konfiguraci WSL nesmí aplikace automaticky otevřít služby do LAN.
- Vybrané projekty jsou skutečné existující adresáře, ideálně např. `~/projects/three-terrain`. Cesta `/mnt/c/...` je také možná, ale může mít jiné vlastnosti oprávnění a watcherů.
- Uživatel si stanoví povolené projektové kořeny v konfiguraci backendu. Aplikace sama neskenuje celý disk.

### 4.1 Navržená struktura repozitáře

```text
wsl-studio/
  package.json
  package-lock.json
  README.md
  .gitignore
  .env.example
  client/
    index.html
    vite.config.ts
    src/
      app/
      components/
      features/
        projects/
        explorer/
        editor/
        terminal/
        preview/
        git/
        agents/
        settings/
      services/
      styles/
      main.ts
  server/
    src/
      index.ts
      config.ts
      routes/
      services/
        project-service.ts
        file-service.ts
        watcher-service.ts
        terminal-manager.ts
        run-manager.ts
        git-service.ts
        agent-manager.ts
      security/
      websocket/
  shared/
    src/
      types.ts
      protocol.ts
  tests/
    unit/
    integration/
    e2e/
  docs/
    architecture.md
    WSL-Studio-vizualizace.png
```

Tato struktura je doporučená, lze ji upravit podle existujícího repozitáře. Důležité je oddělit UI, API, protokol a platformní operace.

## 5. Funkční požadavky

### 5.1 Projekty a horní lišta (MVP)

- Výběr existujícího projektu z povolených kořenových adresářů, seznam nedávných projektů, přidání a odebrání položky bez smazání souborů.
- Projekt má stabilní ID, název a absolutní kanonickou cestu známou backendu.
- Otevření projektu načte strom, Git stav a dostupné relace a obnoví rozložení.
- Přepnutí projektu ukončí jeho aktuální UI watchery, nikoli jeho běžící tmux relace. Relace a dev servery jiných projektů musí být jednoznačně označené.
- Stav připojení WSL/backendu, název distribuce, tlačítka Run/Stop, nabídka skriptů, ovládání layoutu a nastavení.
- Run menu načte `scripts` z `package.json`; pro projekty bez něj lze později přidat vlastní schválené příkazy.

### 5.2 Explorer (MVP)

- Strom skutečných adresářů a souborů; líné načítání obsahu složek, řazení složek před soubory.
- Rozbalení/sbalení, vytvoření, přejmenování, přesun a smazání po potvrzení. Kontextové menu a kopírování relativní cesty.
- Ignorovat nebo skrývat objemné položky jako `.git`, `node_modules`, `dist`; nastavitelná pravidla ignorování. Git interní data se nepovažují za běžné editovatelné soubory.
- Textové soubory otevřít v editoru, obrázky zobrazit v prohlížeči souborů, binární/velké soubory jasně označit; nikdy je omylem nezapsat jako text.
- Změny provedené jiným editorem, Gitem nebo AI agentem se aktualizují přes watcher. Změny v ignorovaných adresářích nesmí zahltit UI.
- Ikony typu souboru, Git indikátory A/M/D/U a indikace otevřených souborů.
- Globální hledání v názvech a později obsahu (`rg`), přístup ze samostatného levého panelu.

### 5.3 Monaco Editor (MVP)

- Více souborů v záložkách, jeden Monaco model pro každé `projectId + relativní cesta` (stabilní URI).
- Syntaxe minimálně TS, JS, JSON, HTML, CSS, Markdown, YAML, Bash; tmavé téma, čísla řádků, minimap, undo/redo, hledání, formátování dle dostupných providerů.
- Ukládání Ctrl+S, indikátor neuložené změny, volitelný autosave s debounce. Při zavírání neuložené záložky vyžádat rozhodnutí.
- Zachovat pozici kurzoru, scroll a otevřené záložky. Reagovat na resize panelu.
- Backend vrací revizi/etag nebo hash. Zápis s očekávanou revizí, aby nepřepsal novější změnu agenta. Při konfliktu zobrazit možnost diff, obnovení nebo vědomého přepsání; nikdy tiché přepsání.
- Při externí změně čistého modelu načíst novou verzi; při externí změně dirty modelu vyžádat řešení konfliktu. Rozpracované buffery nesmí být automaticky zahozeny při přepnutí projektu.
- TypeScript IntelliSense: nejprve standardní Monaco worker; plnohodnotná znalost `tsconfig.json`, importů a nainstalovaných `node_modules` vyžaduje dodatečnou synchronizaci deklarací nebo language server. Nevydávat základní našeptávání za plný VS Code IntelliSense.
- Později rozdělený editor, Go to Definition napříč projektem, diagnostika a rozšířená podpora jazykových serverů.

### 5.4 Interaktivní terminály (nejvyšší priorita MVP)

Terminál musí být skutečný Linuxový PTY, nikoli textové pole odesílající jednotlivé příkazy přes `exec()`.

**Požadované chování:**

- `node-pty` vytvoří proces v adresáři vybraného projektu, s uživatelským prostředím WSL, `TERM=xterm-256color`, zvoleným shellem a rozumným výchozím počtem řádků/sloupců.
- `xterm.js` přijímá živý výstup přes WebSocket a přenáší vstup včetně řídicích sekvencí. `FitAddon` a `ResizeObserver` přeposílají změny `cols/rows`.
- Funguje ANSI barva, historie, šipky, Tab, Ctrl+C, Ctrl+D, Ctrl+Z, kopírování/vkládání, Unicode, české znaky, alternativní obrazovka, interaktivní programy (`vim`, `nano`, `htop`, `git`, `ssh`, `npm`, Codex CLI, Claude Code).
- Více nezávislých relací v jednom projektu; nový terminál, pojmenování, přepínání, odpojení, ukončení a později split view. Relace mají skutečný stav a identifikátor; žádné simulované výpisy.
- Terminály nesmí sdílet vstup omylem. Přepnutí záložky jen změní aktivní relaci.
- Podporovat ztrátu připojení, indikátor reconnect a znovupřipojení s omezeným exponenciálním backoffem. Žádné automatické opakování neodeslaných příkazů.

**Zachování relací (`tmux`):**

- Pro každou trvalou relaci použít samostatnou tmux session se serverem/socketem vyhrazeným WSL Studio. Název generovat z interního ID, nikoli z nekontrolovaného názvu projektu.
- Vytvořit session odděleně (`tmux new-session -d ...`) a PTY použít pro připojení klienta (`tmux attach-session ...`). Při odpojení WebSocketu ukončit pouze připojeného klienta, nikoli samotnou tmux session. Oddělit operace detach a terminate.
- Při obnově stránky znovu připojit klienta k existující session. Stav obrazovky obnoví tmux; volitelně zpřístupnit omezenou historii přes capture-pane. Historie nemusí přesně odpovídat původnímu xterm scrollbacku.
- Relace mají pokud možno přežít restart IDE backendu a zavření Chrome, dokud WSL a tmux server běží. Nepožaduje se přežití `wsl --shutdown`, restartu OS nebo ukončení tmux serveru.
- Ukládat metadata relací a při startu ověřovat skutečnou existenci tmux sessions. Rozlišit aktivní/připojenou, odpojenou, ukončenou a nedostupnou relaci.
- Výchozí režim: jeden zapisující klient relace; druhé okno buď explicitně převezme vstup, nebo sleduje výstup read-only. Vyřešit konflikt resize.
- Omezit fronty, maximální velikost zprávy a počet relací. U pomalého klienta použít backpressure/řízené odpojení; trvalý proces nesmí neomezeně plnit RAM backendu.

### 5.5 Run manager a live preview (MVP)

- Zobrazit a spouštět npm skripty vybraného projektu (např. `npm run dev`, `npm run build`, `npm test`). Podpora pnpm/yarn později nebo podle lockfile.
- Spouštěný skript má vlastní relaci a živý log. Uživatel vidí stavy starting/running/stopped/failed a exit code, je-li známý.
- Run a Stop ovládají konkrétní proces/relaci projektu. Stop nejprve korektní přerušení (např. SIGINT / Ctrl+C v dedikované relaci), poté řízená eskalace jen na identifikovaný procesový strom, nikdy plošné zabíjení Node procesů.
- Port a preview URL vycházejí z nastavení run konfigurace; detekce URL z logu může být doplněk, nikoli jediný zdroj pravdy. Ověřit dostupnost služby s timeoutem; proces running ještě neznamená ready.
- Pravý panel zobrazí skutečnou běžící aplikaci v iframe na odlišném originu (typicky jiný localhost port). Toolbar: URL, refresh, otevřít v nové kartě, maximalizace, volitelně simulace velikosti viewportu.
- Vite HMR funguje nativně v cílovém projektu; uložení přes Monaco aktualizuje soubor na disku a Vite jej detekuje.
- Náhled nesmí dostat přístup k API, tokenům ani DOM IDE. Zachovat oddělení originů, nastavit rozumný iframe sandbox podle potřeb aplikace a ověřit HMR; v MVP podporovat důvěryhodné lokální projekty. Nikdy automaticky nevypínat ochranu cílové stránky, CSP či X-Frame-Options. Pokud se stránka nedá vložit, nabídnout otevření v nové kartě.
- Volitelné 3D statistiky (FPS, triangles, draw calls, ovládání kamery) jsou funkce konkrétního Three.js projektu. Získat je jen pomocí dobrovolné integrace/adapteru a validovaných `postMessage` zpráv z přesného originu; negenerovat fiktivní hodnoty.

### 5.6 Git panel (v1)

- Git status, aktivní větev, seznam staged/unstaged/untracked změn, konfliktů, počty ahead/behind, jsou-li dostupné.
- Kliknutí na změnu otevře Monaco DiffEditor s odpovídajícím srovnáním (HEAD/index/pracovní soubor podle kontextu). Binární soubory jen označit.
- Stage/unstage jednotlivých souborů a výběru, commit s neprázdnou zprávou, refresh.
- Pull/push/fetch a změna větve s potvrzením nebo jasnou indikací spuštění; interaktivní přihlášení lze provést v terminálu. Přihlašovací údaje neukládat do IDE.
- Destruktivní akce (discard, reset, force push) v první verzi raději neimplementovat; později explicitní potvrzení a přesný popis dopadu.
- Git příkazy spouštět s argumenty jako pole (`spawn`, `shell:false`), nikoliv skládáním příkazů z neověřených hodnot. Podporovat mezery a Unicode v cestách; používat oddělovač `--` tam, kde je vhodný, a strojově čitelný výstup.
- Změny od agentů se zobrazují automaticky; nic se samo necommitne ani nepushne.

### 5.7 AI agenti – Codex a Claude Code (v1)

Cílem je ovládat skutečně nainstalované CLI nástroje ve WSL, nikoli emulovat jejich chat nebo přepisovat jejich vlastní přihlašování.

- Panel se seznamem agentů a jejich relací, názvem projektu, pracovním adresářem, časem poslední aktivity a stavem relace.
- Tlačítko Nový agent: zvolí profil (`codex`, `claude`, později vlastní schválený CLI profil), projekt a název relace. Backend ověří dostupnost příkazu a spustí jej v dedikované tmux/PTY relaci.
- Po kliknutí se otevře plnohodnotný terminál agenta včetně jeho TUI; uživatel zadává zadání, odpovídá na otázky a potvrzuje požadované akce přímo v CLI.
- Existující přihlášení a konfigurace v uživatelském profilu WSL se používají standardní cestou CLI. Žádné kopírování přístupových tokenů do browseru, logů nebo konfigurace IDE.
- Agenti mají běžná oprávnění uživatele a vlastní CLI sandbox/politiky. IDE neobchází potvrzení, sandbox ani schvalovací mechanismy.
- Akce: otevřít, odpojit, znovu připojit, přerušit, ukončit s potvrzením. Odpojení neznamená pauzu procesu; skutečné pause/resume pouze při podporovaném a bezpečně definovaném mechanismu.
- Zobrazit změněné soubory přes watcher a Git. Agenta nelze spolehlivě označit jako autora konkrétní změny bez strukturovaných událostí; při více agentech zobrazovat změny projektu, ne vymyšlenou atribuci.
- V MVP/v1 stačí skutečné terminálové stavy (session existuje, klient připojen, proces ukončen) a výstup. Stavy „analyzuje“, „čeká na potvrzení“, „úloha dokončena“ zobrazit až s ověřeným strukturovaným rozhraním konkrétního CLI. Nesmí se odvozovat jako jistota z ANSI logů.
- Více agentů může běžet současně, ale sdílený pracovní strom může způsobovat konflikty. Později přidat volitelné Git worktrees pro oddělené úlohy a zřetelně zobrazit jejich cesty/větve.

### 5.8 Problémy, výstup, stavová lišta a nastavení

- Problémy: Monaco markers a později diagnostika z language serveru, `tsc` nebo linteru. Kliknutí přejde na soubor a řádek.
- Výstup: logy backendu a úloh s úrovní, časem a zdrojem; oddělit od interaktivního PTY. Redigovat citlivé údaje a neukládat standardně celý terminálový stream na disk.
- Ladění: v mockupu je záložka, funkční debugger patří do pozdější fáze (DAP); v první verzi skrýt nebo označit jako nedostupnou, nevytvářet nefunkční ovládací prvky bez vysvětlení.
- Stavová lišta: větev, WSL distribuce, Node verze z backendu, řádek/sloupec, typ souboru, kódování a stav připojení; TypeScript verze pouze pokud je skutečně zjištěná.
- Nastavení: projektové kořeny (serverová konfigurace), shell, rozložení, font/velikost editoru a terminálu, autosave, ignorované vzory, run konfigurace, preview porty, limity relací, profily agentů.

## 6. Návrh API a protokolu

Cesty níže jsou návrh kontraktu; definitivní implementace musí mít sdílené TypeScript typy, runtime validaci vstupů a konzistentní chybové odpovědi. Všechny projektové operace používají ID projektu a relativní cestu, nikoli libovolnou absolutní cestu z klienta.

| Metoda | Endpoint | Účel |
|---|---|---|
| GET | `/api/health` | Stav backendu, WSL a dostupnost nástrojů |
| GET/POST | `/api/projects` | Seznam/přidání povoleného projektu |
| DELETE | `/api/projects/:id` | Odebrání registrace projektu (ne smazání souborů) |
| GET | `/api/projects/:id/tree?path=...` | Obsah adresáře |
| GET | `/api/projects/:id/file?path=...` | Text + revize + metadata |
| PUT | `/api/projects/:id/file` | Zápis s očekávanou revizí |
| POST | `/api/projects/:id/entries` | Vytvoření složky/souboru |
| PATCH | `/api/projects/:id/entries` | Přejmenování/přesun |
| DELETE | `/api/projects/:id/entries` | Potvrzené smazání položky |
| GET | `/api/projects/:id/search?q=...` | Omezené vyhledávání |
| GET/POST | `/api/projects/:id/terminals` | Seznam/vytvoření relace |
| PATCH/DELETE | `/api/terminals/:id` | Přejmenování/ukončení relace |
| GET | `/api/projects/:id/scripts` | Dostupné npm skripty |
| POST | `/api/projects/:id/runs` | Spuštění schválené konfigurace |
| POST | `/api/runs/:id/stop` | Zastavení konkrétní úlohy |
| GET | `/api/projects/:id/git/status` | Stav Git repozitáře |
| GET | `/api/projects/:id/git/diff` | Diff dle cesty a režimu |
| POST | `/api/projects/:id/git/stage` | Stage vybraných položek |
| POST | `/api/projects/:id/git/unstage` | Unstage položek |
| POST | `/api/projects/:id/git/commit` | Commit |
| GET/POST | `/api/projects/:id/agents` | Seznam/spuštění agentů |
| GET/PUT | `/api/settings` | Povolená uživatelská nastavení |
| WS | `/ws/terminal/:id` | Interaktivní PTY stream |
| WS | `/ws/events` | File/Git/run/session události |

Příklady klientských WS zpráv:

```json
{"type":"input","data":"ls -la\r"}
{"type":"resize","cols":120,"rows":32}
{"type":"detach"}
```

Příklady serverových zpráv:

```json
{"type":"output","data":"\u001b[32muser@wsl\u001b[0m:~$ "}
{"type":"status","state":"attached"}
{"type":"exit","code":0}
{"type":"error","code":"SESSION_NOT_FOUND","message":"Relace již neexistuje."}
```

Výstup vkládat do xterm přes `write`, nikoli do HTML. Lze použít binární stream, pokud je jednoznačně dokumentován. Validovat typy, délky, rozsah resize (např. 1–500 sloupců, 1–200 řádků) a oprávnění k relaci. U externích změn posílat relativní cesty a identifikátor projektu. Debounce watcher událostí a případná ztráta událostí musí mít recovery přes nové načtení.

## 7. Bezpečnost a ochrana uživatelských dat

Webový terminál poskytuje plná oprávnění běžného WSL uživatele, včetně potenciálního přístupu k `/mnt/c`, SSH klíčům a lokálním credentialům. Lokální aplikace není automaticky bezpečná jen tím, že běží na localhostu.

- Backend i vývojový frontend vázat na `127.0.0.1` (případně výslovně povolený IPv6 loopback). Nezveřejňovat do LAN/internetu.
- Validovat `Host` a přesný `Origin` u WebSocket handshaku a mutačních API; nepovolit wildcard CORS. Chránit před DNS rebinding a cross-site WebSocket hijacking.
- Použít lokální autentizaci (např. jednorázový bootstrap kód/token v konzoli serveru, poté host-only HttpOnly SameSite=Strict session cookie a kontrola CSRF/originu). Neautorizované API i WS odmítnout. Cookie sama není dostatečnou bariérou mezi různými localhost porty; každý citlivý požadavek musí ověřit přesný origin nebo ekvivalentní ochranu. Pokud cookie/session nelze bezpečně použít, navrhnout a otestovat alternativu.
- Pro interní API i WS používat stejný origin IDE; preview má jiný origin a nesmí dostat session tajemství. Zakázat framing IDE cizími stránkami (`frame-ancestors 'none'`); nastavit CSP kompatibilní s Monaco workers, xterm a povolenými preview originy.
- Projektové file API musí kontrolovat kanonickou cestu, zakázat traversal, absolutní vstupní cesty, únik přes symlink a neautorizované kořeny. U nových cest kontrolovat existující rodič; ošetřit rizika změny symlinku mezi kontrolou a operací. MVP může symlinky v CRUD odmítat.
- Povolený projektový kořen omezuje souborové API, nikoli běžný shell. Pokud by byla později požadována skutečná izolace příkazů, vyžaduje samostatný Linux účet/kontejner nebo jiný systémový sandbox.
- Spouštět backend jako běžný uživatel; nikdy jako root. Destruktivní operace vyžadují potvrzení a nesmí proběhnout na základě pouhého otevření projektu nebo preview URL.
- Nevypisovat tokeny, hesla ani kompletní prostředí procesů do aplikačních logů nebo chyb. Neposílat shell env do frontend API. Nastavení ukládat s omezenými oprávněními a mimo projekt, pokud obsahují lokální cesty.
- Omezit počet relací, velikost souborů, vyhledávacích výsledků a výstupních bufferů. Ošetřit chyby procesu, odpojení a souběžné operace. API nenabízí univerzální neautorizovaný `exec` endpoint.
- Nepřidávat telemetrii ani odesílání obsahu projektů. Externí komunikace samotných CLI agentů se řídí jejich konfigurací.

## 8. Persistence a modely

Doporučené entity (přesná pole se mohou upravit při implementaci):

```ts
interface Project {
  id: string;
  name: string;
  root: string; // server-only kanonická cesta nebo omezené zobrazovací metadata
  lastOpenedAt: string;
}

interface TerminalSession {
  id: string;
  projectId: string;
  name: string;
  kind: 'shell' | 'run' | 'agent';
  tmuxName: string;
  createdAt: string;
  state: 'attached' | 'detached' | 'exited' | 'unavailable';
}

interface RunConfig {
  id: string;
  projectId: string;
  name: string;
  script: string;
  previewPort?: number;
}
```

- Serverové nastavení a metadata projektů/relací: např. `~/.config/wsl-studio/config.json` a `~/.local/state/wsl-studio/`. Atomické uložení, validace schématu a migrace podle `schemaVersion`.
- UI preference, rozložení a záložky: localStorage nebo IndexedDB, klíče oddělené podle projektu.
- Obsah projektových souborů je autoritativně na disku ve WSL, ne v databázi IDE.
- Pro první verzi není nutná SQLite. Je vhodná až při složitější správě historie, konfigurací a úloh. Nezapisovat rozpracovaný kód do další databáze bez jasné recovery politiky.

## 9. Etapy implementace

| Etapa | Obsah | Orientační pracnost |
|---|---|---:|
| 0 – Základ | Repo, Vite, backend, sdílené typy, layout, autentizace | 1–2 dny |
| 1 – Terminál | xterm, node-pty, WS, tmux, reconnect, více relací | 2–3 dny |
| 2 – Soubory/editor | Projekty, Explorer, Monaco, watcher, konflikty | 2–4 dny |
| 3 – Run/preview | npm skripty, procesy, stav, iframe, HMR | 1–2 dny |
| 4 – Git | Status, diff, stage, commit, další operace | 1–3 dny |
| 5 – Agenti | Profily CLI, dedikované relace, panel agentů | 1–2 dny |
| 6 – Stabilizace | Testy, bezpečnost, dokumentace a UX | 2–4 dny |

**MVP:** etapy 0–3 + základní testy a bezpečnostní opatření. **v1:** etapy 0–6. Orientačně 10–20 pracovních dnů pro jednoho zkušeného vývojáře u kvalitnější lokální verze; hrubý prototyp může vzniknout výrazně rychleji. Odhady nejsou měřené a nezahrnují plný debugger, language servery, víceuživatelský režim ani kompatibilitu všech CLI nástrojů.

Po každé etapě musí existovat spustitelná verze. Neimplementovat pokročilé funkce před ověřením základního toku terminal → projekt → editor → preview.

### Pozdější rozšíření (mimo v1)

- LSP a plnohodnotná projektová diagnostika TypeScriptu, dalších jazyků.
- Debug Adapter Protocol, breakpointy a debugger.
- Rozdělené editory a terminály, více pracovních prostorů na jedné obrazovce.
- Git worktrees a paralelní agentové úlohy s oddělenými změnami.
- Strukturované AI události, historie úloh, schvalovací UI pouze prostřednictvím podporovaných rozhraní CLI.
- Správa portů, procesů, zdrojů WSL (CPU/RAM/disk) a více projektových preview.
- Light theme, vlastní klávesové zkratky, paleta příkazů, pluginové rozhraní aplikace.
- Případná vzdálená dostupnost až jako samostatný bezpečnostní návrh.

## 10. Akceptační kritéria a testy

### MVP

- [ ] Po instalaci ve WSL2 lze otevřít IDE v Chrome ve Windows na zdokumentované localhost adrese.
- [ ] Rozhraní odpovídá základnímu layoutu mockupu, panely mají měnitelnou velikost a viditelnost, stav UI se obnoví po reloadu.
- [ ] Backend nepřijímá nepovolený Host/Origin ani neautorizované REST a WS požadavky.
- [ ] Otevření povoleného skutečného projektu zobrazí jeho složky a soubory; cesta mimo povolený kořen je odmítnuta včetně `../` a symlink úniku.
- [ ] Soubor `src/main.ts` lze upravit v Monacu, uložit Ctrl+S a ověřit skutečnou změnu na disku přes Bash.
- [ ] Externí změna přes `sed` nebo jiný editor se promítne do Exploreru/editoru; neuložený konflikt nezpůsobí tiché přepsání.
- [ ] V terminálu funguje `pwd`, `ls`, Unicode, barevné ANSI, autocomplete, Ctrl+C a interaktivní `nano`/`vim` (je-li nástroj nainstalován).
- [ ] Dva terminály lze používat současně, každý s nezávislým vstupem, výstupem a working directory.
- [ ] Změna velikosti panelu korektně aktualizuje PTY a nedochází k rozbitému TUI.
- [ ] Dlouhotrvající příkaz v tmux pokračuje po reloadu, zavření prohlížeče a restartu IDE backendu, pokud WSL a tmux stále běží; ruční ukončení relace proces korektně ukončí.
- [ ] Po ztrátě WS je zobrazen skutečný stav, opětovné připojení neodešle předchozí příkaz podruhé.
- [ ] `npm run dev` spustí skutečný proces projektu v dedikované relaci, preview zobrazí aplikaci na správném portu a uložení souboru vyvolá HMR.
- [ ] Stop ukončí pouze danou run úlohu, ne ostatní projekty nebo terminály.
- [ ] Cizí preview origin nemůže číst IDE API ani otevřít jeho WS bez autorizace a origin kontroly.
- [ ] Chybějící `node-pty` build, tmux, projekt, port nebo selhání dev serveru je srozumitelně oznámeno, bez fiktivního úspěchu.

### v1

- [ ] Git panel správně zobrazuje modifikované a nové soubory, diff, stage/unstage a commit v testovacím repozitáři.
- [ ] Git operace fungují i s názvy souborů s mezerami, pomlčkou a českými znaky.
- [ ] Codex a Claude Code, pokud jsou nainstalované a přihlášené, lze spustit a interaktivně ovládat v samostatných relacích.
- [ ] Odpojení agenta nepřeruší jeho tmux relaci; změny na disku se objeví v Exploreru a Git panelu.
- [ ] Při přepínání projektů se nemíchají relace, obsah editorů, Git stav ani preview adresy.
- [ ] Velké množství výstupu nebo souborových změn nezpůsobí neomezený růst paměti; chyby mají recovery scénář.
- [ ] README obsahuje instalaci, spuštění, konfiguraci, řešení potíží, bezpečnostní limity a způsob ukončení relací.

Testy realizovat v dočasných projektech, ne na uživatelových skutečných repozitářích. Unit testy: cesty, validace, protokol, stavy a konflikty. Integrační: reálný filesystem, Git, PTY/tmux a HTTP/WS autorizace. E2E: layout, editace, terminál a náhled; WSL/Windows localhost forwarding ověřit manuálně v cílovém prostředí, pokud CI neběží ve WSL.

## 11. Předpokládaná instalace a výstupy

Linuxové závislosti pro Ubuntu/Debian ve WSL (příkaz je návrh dokumentace, není zde spuštěný):

```bash
sudo apt update
sudo apt install -y build-essential python3 git tmux ripgrep
node --version
npm --version
```

Node.js instalovat ve WSL (nepoužívat omylem Windows Node binárku); zvolit podporovanou LTS verzi kompatibilní s `node-pty`. Po vytvoření aplikace má README poskytovat např.:

```bash
npm ci
npm run dev
npm run build
npm start
npm test
```

Skripty musí být skutečně vytvořeny a zdokumentovány. `npm run dev` má spouštět frontend i backend jedním příkazem; `npm start` má spustit lokální backend se sestaveným UI. Při chybě buildu nativního modulu nabídnout návod k opravě v Linuxu, ne instalovat závislosti jako Windows modul.

Výstup práce: kompletní zdrojový kód, lockfile, `.env.example` bez tajemství, README, testy, popis architektury a vizuální předloha v `docs/`. Vytvořit jednoduchý samostatný testovací Vite/TypeScript projekt (volitelně Three.js) pro ověření preview, nikoli povinnou součást produkčního IDE.

## 12. Pokyny pro Codex / implementačního agenta

1. Nejdříve přečti toto zadání a vizuální předlohu. Pokud repozitář již existuje, prozkoumej jeho strukturu, respektuj používaný framework a existující konvence; nemaž nesouvisející kód.
2. Vytvoř krátký implementační plán podle etap a uveď rozhodnutí o frameworku, portech, autentizaci a tmux strategii. Preferuj malé ověřitelné celky.
3. První funkční vertikální řez: layout + autentizované API + skutečný interaktivní Bash terminál ve WSL. Ověř vstup, výstup, resize a reconnect; nepoužívej mock terminál jako konečné řešení.
4. Následně přidej projekty, filesystem API a Monaco, potom Run/Preview, Git a agenty. Každý modul udržuj samostatně testovatelný.
5. Udržuj `README.md` a kontrolní seznam akceptačních kritérií aktuální. Testuj po každé etapě; jasně rozliš, co bylo automaticky otestováno a co musí uživatel ověřit ve WSL.
6. Nepřidávej placené služby, cloud ani telemetrii bez explicitního požadavku. Nevymýšlej data, Git změny, výstup terminálu, AI statusy či statistiky preview.
7. Bezpečnostní omezení nepovažuj za volitelnou kosmetiku. Neotevírej porty do LAN, neukládej tokeny v klientovi, neobcházej schvalování CLI a neprováděj destruktivní změny mimo testovací adresáře.
8. Pokud nějaká vlastnost závisí na konkrétní verzi CLI nebo chování WSL, ověř ji v prostředí nebo ji označ jako omezení. Neoznačuj neotestovanou funkci za hotovou.

## 13. Referenční dokumentace

Výchozí odkazy pro implementaci; zadání není rešerší aktuálních verzí balíčků.

- Monaco Editor: https://github.com/microsoft/monaco-editor
- xterm.js: https://xtermjs.org/
- node-pty: https://github.com/microsoft/node-pty
- ws: https://github.com/websockets/ws
- tmux: https://github.com/tmux/tmux/wiki
- Vite: https://vite.dev/
- WSL networking: https://learn.microsoft.com/windows/wsl/networking
- chokidar: https://github.com/paulmillr/chokidar
- ripgrep: https://github.com/BurntSushi/ripgrep
- Git: https://git-scm.com/docs
- Codex CLI: https://github.com/openai/codex
- Claude Code: https://code.claude.com/docs/

---

**Definice úspěchu:** Uživatel otevře vlastní projekt ve WSL Studio, upraví soubor v Monacu, spustí npm dev server, sleduje živý náhled, spustí Codex v nezávislém interaktivním terminálu, zkontroluje změny v Gitu a může zavřít prohlížeč, aniž by tím automaticky zrušil rozpracované tmux relace. Vše v jediném lokálním webovém prostředí a nad skutečnými soubory WSL.
