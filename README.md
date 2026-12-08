# WSL Studio

Lokální webové IDE, které běží uvnitř WSL2 a otevírá se v prohlížeči ve Windows na `localhost`. Pracuje se skutečnými soubory a procesy WSL; terminály jsou skutečné Linuxové PTY v relacích `tmux`, které přežijí reload stránky, zavření prohlížeče i restart backendu. Dev server projektu (např. Vite) se spouští jako úloha v tmux a jeho výstup se zobrazuje v náhledu vedle editoru. Git panel ukazuje skutečný stav repozitáře (status, diff, stage, commit, větve, pull/push). AI agenti (Claude Code, Codex) běží jako skutečná CLI ve vlastních tmux relacích v kořeni projektu.

- Zadání: [`docs/WSL-Studio-zadani.md`](docs/WSL-Studio-zadani.md), vizuální předloha [`docs/WSL-Studio-vizualizace.png`](docs/WSL-Studio-vizualizace.png)
- Návrh implementace: [`docs/navrh-implementace.md`](docs/navrh-implementace.md)
- Architektura: [`docs/architecture.md`](docs/architecture.md)
- Stav akceptačních kritérií: [`docs/acceptance.md`](docs/acceptance.md)

## Stav

| Etapa | Obsah | Stav |
|---|---|---|
| 0 – Základ | repo, backend, sdílené typy, layout, autentizace | **hotovo** |
| 1 – Terminál | xterm.js, node-pty, WS, tmux, reconnect, více relací | **hotovo** |
| 2 – Soubory/editor | Explorer, Monaco, watcher, konflikty, hledání názvů souborů (Ctrl+P), Problémy | **hotovo** |
| 3 – Run/preview | npm skripty a konfigurace úloh, Stop jen stromu úlohy, náhled v iframe, HMR, bridge statistik, panel Výstup, ukázka `examples/three-terrain` | **hotovo** (= MVP) |
| 4 – Git | status, diff (Monaco DiffEditor), stage/unstage, commit, větve, fetch/pull/push, dekorace Exploreru, změny zvenku automaticky | **hotovo** |
| 5 – Agenti | profily Claude Code / Codex z konfigurace, detekce CLI, agent v samostatné tmux relaci, přerušení (Esc), znovu spustit, ukončení, změny v projektu bez atribuce | **hotovo** (ověřeno s testovacím CLI; skutečné Claude Code a Codex ověřit ručně) |
| 6 – Stabilizace | hledání v obsahu (rg), Problémy z `tsc --noEmit`, Výstup s logem backendu a filtry, redakce tajemství, zátěžové testy, test přepínání projektů | **hotovo** (= v1) |

Po v1 doplněno: **zahodit změny** (nesledované do koše IDE), **stash**, **srovnat s remote** (`reset --hard` na upstream s náhledem a zálohou), **nahrazování** v souboru i v projektu, kontrola typů jako **`tsc -b`** pro composite projekty a **typy z node_modules** + volby z tsconfigu v Monacu a panel **Docker** (běžící kontejnery, detail, zastavení). Odložené funkce (debugger, LSP) a vědomě vynechané (pauza agenta, atribuce změn, force push) popisuje [docs/nth.md](docs/nth.md).

Etapy 0–3 tvoří MVP, etapy 0–6 verzi v1. Záložka **Ladění** je podle mockupu vidět, ale je neaktivní – debugger (DAP) patří až za v1 a tooltip to uvádí.

## Požadavky

- Windows 11 + WSL2 (ověřeno na Ubuntu 24.04), Chrome nebo Edge ve Windows
- Linuxový Node.js **24 LTS** z nvm (`.nvmrc`); nepoužívej Windows `node.exe` ani alpha/nightly verze
- Linuxové balíčky:

```bash
sudo apt update
sudo apt install -y build-essential python3 git tmux ripgrep
```

## Instalace a spuštění

```bash
nvm install 24 && nvm use 24
npm ci
npm run build
npm start
```

`npm start` spustí backend na `127.0.0.1:4170` a do konzole vypíše jednorázový přihlašovací odkaz:

```
http://localhost:4170/#token=…
```

Odkaz otevři v prohlížeči ve Windows. Platí 10 minut a dá se použít jen jednou. Prohlížeč pak dostane přihlašovací cookie platnou 30 dní, která přežije i restart backendu. Nový odkaz vygeneruješ kdykoli, i když server běží:

```bash
npm run token          # pro npm start (port 4170)
npm run token -- --dev # pro npm run dev (port 5173)
```

### Skripty

| Příkaz | Co dělá |
|---|---|
| `npm run dev` | vývoj IDE: backend `127.0.0.1:4171` (tsx watch) + Vite `127.0.0.1:5173` s proxy `/api` a `/ws`; otevři `http://localhost:5173/#token=…` z výpisu |
| `npm run build` | build `shared` + `server` (tsc) a `client` (Vite) |
| `npm start` | produkční běh: backend `127.0.0.1:4170` servíruje sestavené UI |
| `npm run token` | nový přihlašovací odkaz |
| `npm run sessions` | výpis tmux relací WSL Studio; `npm run sessions -- --kill-all` je po potvrzení všechny ukončí |
| `npm test` | Vitest: unit + integrační testy (reálný FS, tmux, PTY, HTTP/WS autorizace) |
| `npm run test:e2e` | build + Playwright (headless Chromium ve WSL) |
| `npm run test:stress` | build + zátěžové testy proti produkčnímu backendu (500 MB výstupu terminálu, pomalý klient, 10 000 souborů, Git, hledání, opakované vlny změn); vypisuje naměřenou paměť a časy, trvá ~3 min |
| `npm run typecheck` | typová kontrola všech balíčků |

Ctrl+C na `npm start` / `npm run dev` ukončí jen backend. Terminálové relace i úlohy (dev servery) v tmux běží dál a po dalším startu se k nim znovu připojíš.

## Konfigurace

`~/.config/wsl-studio/config.json` se vytvoří při prvním startu:

```json
{
  "schemaVersion": 1,
  "projectRoots": ["~/projekty", "~/projects"],
  "port": 4170,
  "shell": "",
  "files": {
    "maxTextBytes": 5242880,
    "hide": [".git", ".DS_Store", "Thumbs.db"],
    "exclude": ["node_modules", "dist", "build", "coverage", ".cache", ".next", ".nuxt", ".turbo", ".vite", ".parcel-cache", "__pycache__", ".venv"]
  },
  "agentProfiles": [
    { "id": "claude", "label": "Claude Code", "command": "claude", "args": [], "versionArgs": ["--version"], "interruptKeys": ["Escape"] },
    { "id": "codex", "label": "Codex", "command": "codex", "args": [], "versionArgs": ["--version"], "interruptKeys": ["Escape"] }
  ],
  "docker": { "command": "docker" },
  "limits": { "maxSessionsPerProject": 20, "maxSessionsTotal": 60, "maxClientsPerSession": 4 }
}
```

- `projectRoots` – jediné adresáře, ze kterých lze přidat projekt. Neexistující kořeny se v UI zobrazí jako nedostupné. Aplikace nic jiného neprohledává.
- `shell` – prázdné znamená `$SHELL`, případně `/bin/bash`. Shell se spouští jako login shell, takže se načte nvm, PATH apod.
- `files.hide` – položky, které Explorer vůbec nezobrazí.
- `files.exclude` – položky, které Explorer zobrazí (zašedle), ale nesleduje je watcher a nehledá v nich Ctrl+P. Vzor bez `/` (např. `dist`) platí pro název kdekoli ve stromu, vzor s `/` (např. `packages/x/out`) pro cestu od kořene projektu. Syntaxe glob (picomatch).
- `files.maxTextBytes` – větší soubory se v editoru neotevřou (zobrazí se jen informace).
- `agentProfiles` – jediný zdroj profilů AI agentů (přes UI ani API je nejde přidat ani změnit). `command` je název příkazu nebo absolutní cesta (hledá se v login shellu), `args` pevné argumenty (např. `["--model", "…"]`), `versionArgs` argumenty pro kontrolu dostupnosti, `interruptKeys` klávesy tlačítka *Přerušit* (`Escape`, `Enter`, `Tab`, `C-<písmeno>`, `F1`–`F12`). Chybí-li klíč v souboru (starší konfigurace), použijí se výchozí profily výše.
- `docker.command` – příkaz Docker CLI pro panel Docker (název v `PATH` backendu nebo absolutní cesta, bez shellu). Chybí-li klíč, použije se `docker`.
- Po změně konfigurace restartuj backend.

Stav (`~/.local/state/wsl-studio/`, adresář `0700`, soubory `0600`) obsahuje `projects.json`, `sessions.json`, `runs.json` (konfigurace a běhy úloh), `auth.json` (jen SHA-256 hashe session), `bootstrap.json`, `bootstrap-url` a vygenerovaný `tmux.conf`.

Proměnné prostředí (viz `.env.example`): `WSL_STUDIO_PORT`, `WSL_STUDIO_CONFIG_DIR`, `WSL_STUDIO_STATE_DIR`, `WSL_STUDIO_TMUX_SOCKET`.

## Terminály a relace

- Každý terminál je samostatná tmux session na vyhrazeném serveru `tmux -L wsl-studio`, takže se nemíchá s tvými vlastními tmux relacemi. Název `wsls_<id>` vzniká z interního ID, ne z názvu projektu.
- Tmux nemá status řádek ani prefix (Ctrl+B patří aplikacím). Výstup odrolovaný z obrazovky se ukládá do scrollbacku xterm.js.
- **Odpojení** (ikona zástrčky u relace nebo zavření karty) ukončí jen připojení prohlížeče a relace běží dál. **Ukončení** (ikona koše, s potvrzením) zabije tmux session včetně procesů.
- Ke stejné relaci se může připojit víc oken. Vstup má jen jedno z nich, ostatní relaci jen sledují, dokud nekliknou na „Převzít vstup“. Velikost terminálu určuje okno se vstupem.
- Když spadne spojení, terminál ukáže stav „znovu připojuji (n)“ a zkouší to znovu s rostoucí prodlevou (0,5–10 s, nejvýš 10 pokusů). Psaní je během výpadku vypnuté a nic se nefrontuje, takže se po obnovení spojení žádný příkaz neodešle podruhé.
- Kopírování: Ctrl+C s výběrem nebo Ctrl+Shift+C. Vkládání: Ctrl+V nebo Ctrl+Shift+V. Ctrl+C bez výběru pošle SIGINT.

Ruční správa relací mimo UI:

```bash
npm run sessions                     # výpis
tmux -L wsl-studio attach -t =wsls_… # připojení z běžného terminálu
tmux -L wsl-studio kill-server       # ukončí všechny relace WSL Studio
```

## Spouštění úloh a náhled

- **▶ v horní liště** spustí naposledy použitou konfiguraci. Rozbalovací šipka nabízí uložené konfigurace, všechny skripty z `package.json` a „Spravovat úlohy…“ (pohled ▷ v levé liště). Seznam skriptů se obnoví při změně `package.json` nebo lockfilu.
- **Konfigurace úlohy:** název, skript, argumenty (oddělené mezerou, uvozovky seskupují; předají se za `--` bez shellové interpretace), **port náhledu**, cesta (`/`) a timeout připravenosti (výchozí 60 s). Konfigurace se ukládají per projekt do `~/.local/state/wsl-studio/runs.json`. Spuštění skriptu, který ještě konfiguraci nemá, ji vytvoří automaticky (bez portu).
- **Správce balíčků** se určí podle lockfilu (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock(b)`), pak podle pole `packageManager`, jinak npm. Spouští se `<pm> run <skript> -- <argumenty>`.
- **Úloha běží v tmux relaci** (druh „úloha“ v panelu terminálů), takže přežije reload i restart backendu a její terminál je zároveň úplný log. Spouští se přes login shell uživatele (`$SHELL -lic`, u fish a jiných ne-POSIX shellů `/bin/bash`), takže se načte nvm a PATH. **Node v úloze je tedy výchozí verze z tvého nvm (`nvm alias default`), ne Node backendu.** Pokud projekt potřebuje jinou verzi, nastav `nvm alias default 24` nebo ji uveď ve skriptu.
- **Stavy:** spouští se → běží → (připraveno) → zastavuje se → zastaveno / selhalo (s kódem nebo signálem). „Připraveno“ znamená, že port náhledu odpověděl na HTTP požadavek (127.0.0.1, pak ::1). Nepřipravenost do timeoutu je jen varování, náhled jde zobrazit i tak.
- **Port je zdroj pravdy z konfigurace.** Adresu, kterou dev server vypíše (např. Vite `Local: http://localhost:5174/`), WSL Studio jen nabídne tlačítkem „Použít pro náhled“, které ji uloží do konfigurace. Liší-li se vypsaný port od nastaveného, objeví se varování ve Výstupu.
- **Obsazený port:** před spuštěním se ověří, zda port náhledu už někdo neposlouchá. Pokud ano, WSL Studio nic neukončuje, jen se zeptá, zda spustit přesto. Port samotného IDE nastavit nejde.
- **Stop:** pošle Ctrl+C (jako v terminálu). Když strom procesů úlohy do 5 s neskončí, dostane SIGTERM, po dalších 5 s SIGKILL. Signály jdou **jen na procesy, které byly ve stromu úlohy** v okamžiku zastavení (ověřené podle PID i času startu z `/proc`, takže recyklované PID se nezasáhne); jiné procesy na stejném portu ani jinde se nikdy plošně nezabíjejí. Stav „zastaveno“ se nastaví, až zanikne celý strom.
- **Restart** běžící úlohy ji nejdřív zastaví stejným postupem. Opakované spuštění použije stejnou tmux relaci (log se před tím vymaže). **Zavřít** ukončí relaci úlohy (jen když neběží).
- **Náhled** (pravý panel) ukazuje úlohu vybranou v rozbalovacím seznamu, jinak naposledy spuštěnou úlohu s portem. Nabízí obnovit, otevřít v nové kartě, maximalizovat a pevné viewporty (celá plocha, mobil 375×667, tablet 768×1024, notebook 1280×800; pevný viewport se zmenší, aby se vešel). Když úloha neběží, port ještě neodpovídá, stránka není dostupná nebo zakazuje vložení do rámu (`X-Frame-Options`, CSP `frame-ancestors`), náhled to řekne a nabídne log nebo otevření v nové kartě – **ochranu cílové stránky nijak neobchází**.
- **HMR** funguje, protože Vite běží přímo ve WSL na skutečných souborech: Ctrl+S v editoru → watcher Vite → aktualizace v náhledu.
- **Výstup** (spodní panel): přepínač *Projekt* / *Backend*. *Projekt* = události úloh (spuštění, připravenost, konec, varování portu) s odkazem na log, výsledky Git operací, agentů a kontroly TypeScriptu – s filtrem zdroje. *Backend* = log backendu (posledních 2 000 záznamů v paměti). Obojí s časem, úrovní a zdrojem, filtrem „jen varování a chyby“ a kopírováním. Počet nových varování je u záložky. Úplný výstup procesu je v jeho terminálu; nic z Výstupu se neukládá na disk.

### Bridge statistik (volitelný)

Náhled umí zobrazit statistiky a ovládat kameru 3D aplikace, pokud aplikace sama zapojí malý adaptér (vzor: [`examples/three-terrain/src/wsl-studio-bridge.ts`](examples/three-terrain/src/wsl-studio-bridge.ts)). Bez něj se statistiky nezobrazují vůbec – nic se neodhaduje.

- IDE po načtení iframe pošle `{ source: 'wsl-studio', v: 1, type: 'init' }`, aplikace odpoví `hello` (schopnosti `stats`, `camera`) a pak zhruba 2× za sekundu `stats` (`fps`, `frameMs`, `triangles`, `drawCalls`, `geometries`, `textures` – hodnoty z `renderer.info` a skutečně změřených snímků).
- IDE přijímá zprávy jen z přesného originu náhledu a jen z okna svého iframe, validuje je schématem a omezuje na 20 zpráv/s. Kamera: `reset`, `fit`, `top`, `front`; aplikace je přijímá jen z originu, který poslal `init`.

### Ukázkový projekt `examples/three-terrain`

Samostatný projekt Vite + TypeScript + Three.js (procedurální ostrov, OrbitControls, bridge). Není závislostí IDE.

```bash
cd examples/three-terrain && npm install
```

V IDE přidej projekt `wsl-studio/examples/three-terrain` (repo leží v `~/projekty`), v ▶ spusť `dev`, v „Spravovat úlohy…“ nastav port náhledu **5174** (nebo klikni „Použít pro náhled“), a pak uprav třeba `COLORS` v `src/terrain.ts` a ulož.

## AI agenti

Panel **AI agenti** (ikona robota v levé liště; zelené číslo = počet běžících agentů v projektu) spouští skutečná CLI agentů. IDE neemuluje jejich chat, nečte jejich přihlašovací údaje a jejich výstup nijak nevykládá.

- **Profily** jsou jen z `config.json` (`agentProfiles`, výchozí Claude Code a Codex). U každého profilu je vidět, jestli je CLI dostupné: kontrola spustí v login shellu `command -v <cli>` a `<cli> --version` (výsledek se pamatuje 60 s, ⟳ zkontroluje znovu). Nedostupný profil spustit nejde.
- **Spuštění** (▷ u profilu nebo **+** → dialog s profilem, projektem a názvem) vytvoří samostatnou tmux relaci typu agent: CLI běží v login shellu (nvm, `~/.local/bin`…) v kořeni projektu, s tvým přihlášením a nastavením CLI. Terminál agenta se otevře ve spodním panelu jako ostatní relace (ikona robota) a přežije reload, zavření prohlížeče i restart backendu.
- **Potvrzování a sandbox** řeší samo CLI – IDE nepřidává žádné přepínače typu „přeskočit potvrzení“ a odpovídáš přímo v terminálu agenta.
- **Přerušit** pošle klávesy z profilu (výchozí Esc – Claude Code i Codex tím přeruší rozpracovanou odpověď, CLI běží dál). **Pauza** se záměrně neimplementuje.
- **Odpojit** zavře jen okno terminálu, agent pracuje dál. **Ukončit** (s potvrzením) zabije relaci včetně CLI a procesů, které spustilo.
- **Konec CLI:** relace zůstane otevřená s posledním výstupem, stav ukazuje „proces skončil (kód N)“, Výstup to zaznamená a tlačítko **Znovu** spustí CLI ve stejné relaci.
- **Stavy** jsou jen skutečné stavy relace a procesu (připojeno/odpojeno, běží/skončil s kódem, poslední aktivita výstupu). Stavy jako „přemýšlí“ nebo „čeká na schválení“ IDE neodvozuje.
- **Změny v projektu:** panel ukazuje počet necommitnutých změn z Gitu (odkaz do panelu Git) a soubory změněné od otevření okna (watcher). Změny se **nepřiřazují** konkrétnímu agentovi, protože IDE nemá spolehlivý údaj, kdo soubor změnil. Běží-li v projektu víc agentů, panel upozorní, že sdílejí pracovní strom a mohou si přepisovat změny (pro izolaci použij vlastní `git worktree` a projekt v něm).
- Události agentů (spuštění, konec s kódem, ukončení) jsou ve spodní záložce **Výstup**.

## Docker

Panel **Docker** (ikona velryby v levé liště pod AI agenty) ukazuje stav Dockeru a běžící kontejnery. Pracuje s `docker` CLI ve WSL (Docker Desktop s WSL integration i Docker Engine nainstalovaný přímo ve WSL); s projekty nesouvisí.

- **Stav démona** nahoře: „Běží · Docker Desktop 4.x · engine 29.x“, případně srozumitelný důvod, proč Docker není k dispozici (CLI chybí / není zapnutá WSL integration, démon neběží, chybí práva k socketu). Kontroluje se každých 5 s, jen když je panel otevřený a okno viditelné; ⟳ obnoví hned.
- **Seznam** běžících kontejnerů (`docker ps`) seskupený podle compose projektu: název, publikované porty (odkaz `http://localhost:PORT/` do nové karty, max. 3, zbytek jako „+N“) nebo image, když kontejner žádný port nepublikuje.
- **Detail** (klik na řádek) ve stejném panelu: stav a zdraví, image, ID, kdy vznikl a běží, příkaz, adresář, uživatel, restart policy, porty, compose projekt/služba/soubory, Dev Container, sítě a IP, připojené svazky (u Docker Desktopu se skutečnou cestou ve WSL) a **jen názvy** proměnných prostředí – hodnoty se do prohlížeče neposílají a příkaz prochází redakcí tajemství. ← vrátí seznam.
- **Zastavit** (s potvrzením) spustí `docker stop --time 10` – SIGTERM a po 10 s SIGKILL. Dialog upozorní, když byl kontejner spuštěn s `--rm` (Docker ho smaže), když jde o Dev Container (připojený editor se odpojí) a ke kterému compose projektu patří (ostatní služby běží dál). Jiné akce (start, restart, smazání, exec, logy) panel záměrně nenabízí.

## Git

Git panel je v levé liště (ikona větve, s počtem změněných souborů) a zároveň ve spodní záložce **Git**. Pracuje s git CLI ve WSL nad skutečným repozitářem projektu; nic se necommituje ani nepushuje samo.

- **Stav:** větev (nebo odpojená HEAD), upstream a ↑ahead ↓behind (podle posledního fetch), probíhající merge/rebase/cherry-pick, seznamy *Konflikty*, *Připravené změny* (staged), *Změny* (unstaged) a *Nesledované*. Stav se obnoví sám po změně souborů (watcher), po změně `.git/HEAD`, indexu nebo refs (např. `git` v terminálu nebo agent), po operacích, při návratu do okna a ručně ⟳.
- **Explorer** značí soubory písmenem a barvou: **M** změněný, **A** přidaný, **U** nesledovaný, **D** smazaný, **R** přejmenovaný, **C** konflikt. Složka se změnami má tečku.
- **Porovnání:** klik na soubor otevře Monaco DiffEditor jako záložku editoru (jen ke čtení): *Změny* = index ↔ pracovní strom, *Připravené* = HEAD ↔ index (u přejmenování z původní cesty), *Nesledované* = prázdné ↔ soubor, *Konflikt* = HEAD ↔ soubor s konfliktními značkami. Binární soubory a soubory nad 2 MB se jen označí.
- **Stage/unstage:** zaškrtávátko u souboru, nebo **+** / **−** u sekce pro všechny. Konflikt se označí jako vyřešený (`git add`) až po potvrzení.
- **Commit:** zpráva (Ctrl+Enter) se předá gitu přes stdin beze změny (`--cleanup=whitespace`, řádky s `#` zůstanou). Spouští se hooky repozitáře (limit 5 min). Rozepsaná zpráva se pamatuje per projekt. Pokud je projekt podadresář repozitáře a v repozitáři jsou připravené změny mimo projekt, IDE na to upozorní – commit by je zahrnul.
- **Větve:** tlačítko s názvem větve nabídne lokální větve, vzdálené větve (přepnutí vytvoří sledující lokální větev) a *Nová větev…* (`git switch -c`). Máš-li v editoru neuložené soubory, IDE se nejdřív zeptá. Přepnutí, které by přepsalo necommitnuté změny, git odmítne.
- **Fetch / Pull / Push:** fetch běží hned, pull (`git pull --ff-only`, nikdy merge commit) a push s potvrzením. Větev bez upstreamu nabídne `git push -u origin <větev>`. Odmítnutý push se jen oznámí (**žádný force push**). Průběh je vidět v hlavičce panelu a ve stavové liště, výsledek ve **Výstupu**.
- **Přihlášení:** git běží neinteraktivně (`GIT_TERMINAL_PROMPT=0`, SSH `BatchMode=yes`, `GCM_INTERACTIVE=never`) a IDE žádné přihlašovací údaje nepřijímá ani neukládá. Když remote vyžaduje přihlášení, IDE nabídne **terminál s předvyplněným příkazem** (např. `git push`), který potvrdíš Enterem a přihlásíš se tam (SSH klíč, token, credential helper). Klíč bez hesla, SSH agent (pokud ho backend zdědil v `SSH_AUTH_SOCK` – tedy pokud běžel při `npm start`) a nastavený credential helper git z panelu použije normálně; ptát se na heslo ale nemůže.
- **Zahodit změny:** kontextové menu u souboru (*Zahodit změny…* / *Přesunout do koše…*) nebo ↶ u sekce *Změny* / *Nesledované*. Vždy s potvrzením a výčtem souborů. Nepřipravené změny sledovaných souborů se **nevratně** vrátí do stavu z indexu (`git restore --worktree`; připravené části zůstanou). **Nesledované** soubory a složky se nemažou, ale přesunou do **koše IDE** `<stavový adresář>/trash/<čas>-<projekt>/<cesta>` (výchozí `~/.local/state/wsl-studio/trash`); záznamy starší než 14 dní se při startu backendu smažou. Soubory v konfliktu se nezahazují. Máš-li soubor v editoru neuložený, dialog na to upozorní.
- **Stash** (menu `⋯` v hlavičce Git panelu): *Uložit do stash* (popis, volitelně i nesledované soubory; u projektu v podadresáři repozitáře jen jeho adresář), seznam stashů s *Apply*, *Pop* a *Smazat* (s potvrzením). Operace ověřují hash stashe – když se seznam mezitím změnil (agent, terminál), odmítnou se a seznam se obnoví. Konflikt při apply/pop git oznámí a soubory se objeví v sekci *Konflikty*.
- **Srovnat s remote** (menu `⋯`, jen větev s upstreamem) = `git reset --hard @{upstream}` jako „úklid“ lokální větve. Dialog nejdřív ukáže náhled podle posledního fetch: lokální commity, které remote nemá (zůstanou jen v reflogu), necommitnuté změny sledovaných souborů a nesledované soubory; tlačítkem *Fetch a obnovit* náhled aktualizuješ. Volby: **zálohovat změny do stash** (výchozí zapnuto, stash „WSL Studio: záloha před reset --hard…“) a **přesunout nesledované do koše IDE** (výchozí vypnuto – jako `git clean`, ale vratně). Reset se provede jen tehdy, když HEAD i upstream odpovídají náhledu; jinak se odmítne a náhled se obnoví. Předchozí HEAD se vypíše do Výstupu i do hlášky (`git reset --hard <hash>` ho vrátí). U projektu v podadresáři repozitáře dialog upozorní, že reset se týká celého repozitáře.
- **Neimplementováno záměrně:** force push (ani `--force-with-lease`), rebase, merge – to patří do terminálu.
- **Názvy souborů** s mezerami, pomlčkou na začátku, češtinou i znaky `* ? [ ] :` fungují: cesty jdou gitu přes stdin oddělené NUL a pathspecy se berou doslova (`GIT_LITERAL_PATHSPECS=1`).

## Soubory a editor

- **Explorer:** složky před soubory, české řazení. Kontextové menu nabízí nový soubor nebo složku, přejmenování (F2), smazání (Del), kopírování relativní či absolutní cesty a „Otevřít terminál zde“. Přesun funguje tažením, s potvrzením. Klávesnice: šipky, Enter.
- **Mazání je trvalé** (žádný koš) a vždy vyžaduje potvrzení s počtem mazaných položek. Přejmenování ani přesun nikdy nepřepíše existující položku.
- **Monaco editor** s barvením syntaxe pro běžné jazyky. Ctrl+S uloží, tečka v záložce značí neuložené změny. Automatické ukládání je ve výchozím stavu **vypnuté** a zapíná se v menu `⋯` nad editorem (ukládá 1 s po poslední změně).
- **Konflikty:** každé uložení posílá revizi (hash obsahu), ze které buffer vznikl. Pokud se soubor mezitím změnil na disku (agent, `git checkout`, jiný editor), server zápis odmítne a editor ukáže banner s volbami *Porovnat* (diff disk ↔ buffer), *Načíst z disku*, *Přepsat disk mou verzí* (s potvrzením) a *Později*. Nic se nepřepíše potichu. Čisté (neuložené změny nemající) soubory se při externí změně načtou automaticky.
- **Watcher** (chokidar/inotify) běží jen pro projekty otevřené v nějakém okně. Na `/mnt/c` (drvfs/9p) přepne na pomalejší polling a stavová lišta to ukáže. Při vyčerpání limitu inotify zobrazí varování, viz Řešení potíží.
- **Obrázky** (png, jpg, gif, webp, svg, ico, bmp, avif) se zobrazí v prohlížeči obrázků. SVG se servíruje s `CSP: sandbox`, takže jeho skripty neběží. Binární a příliš velké soubory editor neotevře.
- **Ctrl+P:** fuzzy hledání podle názvu souboru (přes `rg --files`, bez vyloučených složek; bez `rg` pomalejší průchod souborů).
- **Ctrl+Shift+F – hledání v obsahu** (panel Hledání → *V obsahu*): `rg --json` v kořeni projektu, výsledky seskupené po souborech s náhledem řádku; klik otevře soubor a vybere shodu. Volby: rozlišovat velikost písmen, celá slova, regulární výraz (syntaxe ripgrep/Rust), *Zahrnout / vyloučit* (globy oddělené čárkou, např. `src/**, *.ts` / `*.test.ts`). Respektuje `.gitignore` (v Git repozitáři) a `files.hide`/`files.exclude`; soubory nad 2 MB a binární se přeskočí. Limity: 1 000 shod (50 na soubor), 10 s – při dosažení to panel řekne. Nový dotaz zruší předchozí běžící hledání. Bez `rg` hledání v obsahu nefunguje (panel to oznámí).
- **Nahrazování:** v otevřeném souboru **Ctrl+H** (nahrazování Monaca, vrací se Ctrl+Z). V projektu **Ctrl+Shift+H** nebo ikona *Nahradit* v panelu hledání: pole *Nahradit za*, náhled u každé shody (přeškrtnutý původní text a náhrada), u souboru *Nahradit v souboru* a *Vynechat*, nahoře *Nahradit vše* (Ctrl+Enter). Vždy s potvrzením (počet shod a souborů). V regex režimu náhrada podporuje `$1`, `$<jméno>`, `$&`, `$$`. Server soubor znovu načte, nahradí po řádcích JS regexem ze stejného dotazu a zapíše atomicky s kontrolou revize (zachová BOM, CRLF i práva). Soubor se **přeskočí**, když počet shod nesouhlasí s výsledkem hledání (soubor se mezitím změnil, nebo se výraz v JS chová jinak než v rg), když se změní během zápisu, nebo když má v editoru neuložené změny. Přeskočené soubory s důvodem jsou ve Výstupu (zdroj *Nahrazení*). Nahrazení v projektu nejde vrátit z IDE (u souborů v Gitu přes *Zahodit změny*). Výraz, který může odpovídat prázdnému textu (např. `x*`), se nepoužije.
- **Problémy** mají dvě části:
  - **TypeScript (tsc)** – tlačítko *Kontrola TypeScriptu* spustí TypeScript **z node_modules projektu** (Node backendu, bez shellu). Dva režimy, výběr v rozbalovacím seznamu:
    - **`tsc -b`** (výchozí, má-li `tsconfig.json` `references` – „solution“ ze šablony Vite i composite monorepo): jako `tsc -b`, tedy reference v pořadí závislostí, ale přes API TypeScriptu (`createSolutionBuilder`) s výstupy **jen v paměti** – do projektu se nic nezapíše (ani `.tsbuildinfo`, ani `dist`). Najde i chyby, které `tsc -p` u neposestavených referencí schová za TS6305. Projekty, jejichž výstupy na disku jsou aktuální a bez chyb (podle jejich `.tsbuildinfo`), se nepřekládají znovu – stejně jako u `tsc -b`.
    - **`tsc --noEmit -p <tsconfig>`** pro jednotlivý tsconfig (incremental cache jde do dočasného adresáře, takže ani tady se `.tsbuildinfo` do projektu nezapíše).
    Běží jen na pokyn (limit 5 min, jde zastavit), výsledek se drží do restartu backendu; po změně zdrojových souborů panel upozorní, že je výsledek možná zastaralý. Klik na chybu otevře soubor na řádku.
  - **Otevřené soubory (editor)** – diagnostika Monaca pro **otevřené** soubory TS/JS/JSON/CSS/HTML (bez LSP). **IntelliSense s typy z node_modules:** po otevření TS/JS souboru backend posbírá deklarace (`.d.ts`) závislostí z `package.json` a `@types/*` (podle `compilerOptions.types`, jinak všech) včetně jejich závislostí, a výsledné `compilerOptions` z tsconfigu (přes TypeScript projektu, tedy i s `extends`; bez TypeScriptu jen ze souboru). Monaco pak zná typy knihoven (doplňování, hover, chyby typů), `paths` aliasy, `strict`, `jsx`, `lib` a další volby. Stav a tlačítko *Načíst znovu* (např. po `npm install`) jsou v Problémech. Omezení: soubory projektu zná Monaco jen **otevřené** (import z neotevřeného souboru je `any`), modulová resoluce je vždy `bundler`, vzory `exports` s `*` se neprocházejí, limity 16 MB / 4 000 souborů / 400 balíčků (balíček nad 8 MB se načte jen částečně, soubor nad 4 MB se přeskočí – panel to ukáže). Čte se jen `node_modules` uvnitř nakonfigurovaných kořenů projektů. Chyby „modul nenalezen“ se dál potlačují. Rozhodující kontrola je pořád *Kontrola TypeScriptu*.
- **Stavová lišta:** řádek a sloupec, výběr, odsazení, kódování (UTF-8 / UTF-8 s BOM), konce řádků (LF/CRLF, při uložení se zachovají), jazyk. Verze TypeScriptu a Vite se zobrazí jen tehdy, pokud jsou nainstalované v `node_modules` projektu.

Omezení:

- Ukládá se atomicky (dočasný soubor → `fsync` → přejmenování) se zachováním práv souboru. Hardlink na uložený soubor tím ale přestane sdílet obsah. Symlink uvnitř projektu se ukládá do cíle, symlink mimo projekt se nedá otevřít ani zapsat.
- Mezi kontrolou revize a zápisem je krátké okno (TOCTOU). Změna jiného procesu v těch několika milisekundách by se přepsala. Kontrola je ochrana proti běžným konfliktům, ne zámek.
- Obsah `.git` je v Exploreru skrytý a souborové API do něj nedovolí zapisovat.

## Bezpečnost

Webový terminál má plná oprávnění tvého WSL uživatele, včetně přístupu k `/mnt/c`, SSH klíčům a dalším přihlašovacím údajům. Proto:

- Backend i vývojový Vite naslouchají jen na `127.0.0.1`. Do LAN se nic neotevírá.
- **Host allowlist** (`localhost:<port>`, `127.0.0.1:<port>`) chrání proti DNS rebindingu.
- **Přihlášení:** jednorázový token se předává v URL fragmentu (`#`), takže neodchází v HTTP požadavcích, nezůstává v logu a po použití zmizí z adresního řádku. Následuje cookie `HttpOnly; SameSite=Strict`.
- **Mutační API:** vyžaduje přesný `Origin`, hlavičku `X-WSL-Studio: 1` a JSON. Cizí stránky, včetně náhledu na jiném localhost portu, tak nedokážou poslat ani jednoduchý POST. Server nevrací žádné CORS hlavičky.
- **`Sec-Fetch-Site`:** pokud prohlížeč posílá hodnotu jinou než `same-origin`/`none`, požadavek se odmítne. Platí i pro čtecí GET.
- **WebSocket:** před upgradem se kontroluje Host, přesný Origin, cookie a jednorázový ticket (30 s) vázaný na konkrétní relaci. Prohlížeč na WebSocket neaplikuje CORS a cookie by poslal i z jiného localhost portu, proto je ticket druhá nezávislá bariéra.
- **Hlavičky:** CSP s `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: no-referrer`.
- **Náhled:** aplikace v náhledu běží na jiném originu (`localhost:<port úlohy>`), takže na API ani WebSocket IDE nedosáhne (viz výše) a nemůže číst DOM IDE. Iframe má `sandbox` bez `allow-top-navigation` (nepřesměruje IDE) a `referrerpolicy="no-referrer"`. Do náhledu jde vložit jen `localhost`/`127.0.0.1` s portem z konfigurace úlohy. Kontrola dostupnosti (`/preview-check`) se ptá jen na loopback a jen na porty náhledu daného projektu, takže ji nelze zneužít jako proxy.
- **Úlohy:** spouští se jen skript, který v `package.json` skutečně existuje, a argumenty jdou jako samostatné položky (žádné skládání shellového řetězce).
- **Git:** `spawn('git', [...])` bez shellu, cesty přes stdin (NUL) a doslovné pathspecy, cesty mimo projekt a do `.git` se odmítnou, název větve se ověří (`git check-ref-format --branch`, nesmí začínat `-`). Destruktivní operace (zahodit změny, stash drop, srovnat s remote) vyžadují v API `confirm: true` a v UI potvrzení s přesným výčtem dopadu; nesledované soubory se nemažou, ale přesouvají do koše IDE; reset na upstream ověří, že se stav od náhledu nezměnil. Force push není. Přihlašovací údaje IDE nikdy nepřijímá; proměnné jako `GIT_DIR` nebo `GIT_ASKPASS` z prostředí backendu se gitu nepředávají.
- **Procesy:** spouštějí se výhradně jako `execFile`/`spawn` s polem argumentů a bez shellu. Neexistuje žádný obecný `exec` endpoint.
- **Prostředí:** shell v relacích nedostane proměnné backendu (`npm_*`, `WSL_STUDIO_*`, `NODE_OPTIONS`…) ani proměnné rodičovské relace Claude Code (`CLAUDECODE`, `CLAUDE_CODE_SESSION_*`…, kdyby byl backend spuštěný z ní). Tokeny ani prostředí se nelogují.
- **Redakce:** log backendu, Výstup a chybové hlášky gitu procházejí redakcí – tokeny v URL a query (`token=`, `password=`, `api_key=`…), přihlašovací údaje v URL (`https://user:token@…`), hlavičky `Authorization`/`PRIVATE-TOKEN`, známé formáty tokenů (GitLab `glpat-`, GitHub `ghp_`/`github_pat_`, `sk-…`, Slack, AWS, JWT) a hodnoty proměnných prostředí backendu, jejichž název obsahuje `TOKEN`, `SECRET`, `PASSWORD`, `PSW`, `API_KEY`… Redakce je pojistka, ne záruka – výstup terminálů se neredukuje (je to tvůj terminál).
- **Hledání a tsc:** `rg` i `tsc` se spouštějí bez shellu s argumenty jako pole; dotaz jde jako hodnota `--regexp`, takže ho rg nemůže brát jako přepínač. tsconfig musí ležet v projektu. Nahrazování zapisuje jen soubory projektu přes stejnou kontrolu cest a revizí jako editor. Typy pro Monaco se čtou jen z `node_modules` uvnitř kořenů projektů (symlink mimo ně se přeskočí).
- **Agenti:** spustit jde jen profil z `config.json` (API přijímá jen ID profilu, ne příkaz), příkaz a argumenty jdou jako samostatné položky. IDE nepřidává přepínače obcházející sandbox nebo potvrzení CLI a nekopíruje ani nečte tokeny agentů – CLI si je čte samo ze svých souborů.
- **Root:** backend odmítne start pod rootem.

Známá omezení:

- Kořeny projektů omezují jen souborové API, ne shell. V terminálu máš běžná práva uživatele.
- Ostatní procesy stejného Linux uživatele jsou považované za důvěryhodné (mohou číst `~/.local/state/wsl-studio` i ovládat tmux).
- Chrome a Edge si rezervují některé zkratky (Ctrl+W, Ctrl+T, Ctrl+N). Do terminálu se nedostanou, takže třeba Ctrl+W v nano zavře kartu.

## Řešení potíží

| Problém | Řešení |
|---|---|
| Stránka se z Windows neotevře | Ověř, že backend běží (`ss -ltn \| grep 4170`). Ve WSL v režimu `nat` musí být zapnutý localhost forwarding (`localhostForwarding=true` v `%UserProfile%\.wslconfig`, výchozí). Případně zkus `networkingMode=mirrored` a `wsl --shutdown`. |
| `node-pty nelze načíst` | Používáš Linuxový Node z nvm (`which node` musí ukazovat do `~/.nvm`)? Nainstaluj `build-essential python3` a spusť `npm rebuild node-pty`. |
| npm hlásí `install-scripts … not yet covered by allowScripts` | npm 12 spouští instalační skripty jen pro schválené balíčky (`allowScripts` v `package.json`). Po upgradu `node-pty`/`esbuild` je schval: `npm install-scripts approve node-pty esbuild`. |
| `tmux není nainstalován` | `sudo apt install tmux` a restartuj backend |
| `rg chybí` ve stavové liště | `sudo apt install ripgrep` (Ctrl+P funguje i bez něj, ale pomaleji; hledání v obsahu ne) |
| Hledání v obsahu nenajde soubor, který tam je | Je v `.gitignore`, ve `files.exclude`/`files.hide`, větší než 2 MB, nebo binární? Hledání to záměrně přeskakuje. |
| Problémy: „Projekt nemá nainstalovaný TypeScript“ | Kontrola používá TypeScript z `node_modules` projektu – spusť `npm install`. Globální `tsc` se nepoužívá. |
| Problémy: TS6305 „Output file … has not been built“ | Zvolený režim `tsc -p` u projektu s `composite` referencemi. Vyber v seznamu `tsconfig.json (tsc -b)`. |
| Varování „Vyčerpán limit inotify“ | Zvyš limit: `echo fs.inotify.max_user_watches=524288 \| sudo tee /etc/sysctl.d/60-inotify.conf && sudo sysctl --system`, případně přidej velké složky do `files.exclude` |
| Změny souborů z Windows (`/mnt/c/…`) se projeví se zpožděním | Na drvfs nefunguje inotify, používá se polling (interval 1,5 s). Projekty drž raději ve Linuxovém FS (`~/projekty`). |
| Editor hlásí chyby importů nebo typů z knihoven | Monaco zná jen otevřené soubory a načtené typy (viz stav *IntelliSense* v Problémech, případně *Načíst znovu* po `npm install`). Rozhodující je *Kontrola TypeScriptu*. |
| Nahrazení přeskočilo soubor („počet shod nesouhlasí“) | Soubor se od hledání změnil, nebo se regulární výraz v JS chová jinak než v rg (např. `\w` s diakritikou). Hledej znovu (Enter) a zkus to znovu; důvody jsou ve Výstupu. |
| Kde najdu soubory z „Přesunout do koše“? | `~/.local/state/wsl-studio/trash/<čas>-<projekt>/` (nebo `$WSL_STUDIO_STATE_DIR/trash`); přesnou cestu ukáže hláška po akci. Starší než 14 dní se mažou. |
| Port 4170 je obsazený | Neběží už jiná instance? `ss -ltnp \| grep 4170`, případně `WSL_STUDIO_PORT=4180 npm start` |
| Přihlašovací odkaz nefunguje | Platí 10 minut a jen jednou: `npm run token` |
| Náhled: „Port … už používá jiný proces“ | Běží jiná instance dev serveru (třeba z vlastního terminálu)? `ss -ltnp \| grep <port>`. WSL Studio cizí procesy nezabíjí. Vite bez `--strictPort` by si vzal jiný port a náhled by ukazoval ten starý proces – doporučujeme `--strictPort`. |
| Náhled: „čekám na port“ | Odpovídá port v konfiguraci tomu, co dev server vypsal? Klikni „Použít pro náhled“ u detekované adresy, nebo „Přesto zobrazit“. Vite musí poslouchat na `localhost`/`127.0.0.1`. |
| Náhled: „Stránku nelze vložit do náhledu“ | Stránka posílá `X-Frame-Options` nebo CSP `frame-ancestors`. Otevři ji v nové kartě, případně upravit hlavičky ve vlastním dev serveru. |
| Náhled z Windows nefunguje, i když IDE ano | Port dev serveru musí být z Windows dostupný přes localhost forwarding stejně jako port IDE (zatím ručně neověřeno). Vite na `localhost` může poslouchat jen na `::1`; pokud forwarding v režimu `nat` IPv6 nepřenese, zkus `--host 127.0.0.1`. |
| Úloha běží s jinou verzí Node | Úloha používá login shell, tedy `nvm alias default`. `nvm alias default 24` nebo `.nvmrc` + `nvm use` ve skriptu. |
| Úloha nejde zastavit | Stop eskaluje Ctrl+C → SIGTERM → SIGKILL na strom procesů úlohy (max. ~10 s). Procesy, které se od stromu odpojily (`setsid`, démoni), nezasáhne – ukonči je ručně. |
| Git panel: „Projekt není Git repozitář“ | Projekt (ani žádný nadřazený adresář) není repozitář. `git init` v terminálu – panel nabídne terminál s předvyplněným příkazem. |
| Git: „Git nezná tvé jméno a e-mail“ | `git config --global user.name "Jméno"` a `git config --global user.email "email@example.com"` v terminálu |
| Git: „vyžaduje přihlášení“ | Otevři nabídnutý terminál a spusť příkaz tam (SSH: `ssh-add`, HTTPS: token / credential helper, např. `git config --global credential.helper store` nebo Git Credential Manager). Potom zkus akci v panelu znovu. |
| Git: „s repozitářem právě pracuje jiný proces (index.lock)“ | Běží jiný git (agent, terminál)? Počkej. Pokud ne, smaž `.git/index.lock` ručně. |
| Git: odmítá repozitář „dubious ownership“ | Repozitář patří jinému uživateli (typicky `/mnt/c`). `git config --global --add safe.directory <cesta>` |
| Git: pull hlásí, že fast-forward není možný | Lokální a vzdálená větev se rozešly. Sluč nebo rebasuj ručně v terminálu (`git pull --rebase` nebo `git merge`). |
| Agent: „není nainstalován – příkaz nebyl v login shellu nalezen“ | CLI musí být v `PATH` login shellu (`bash -lic 'command -v claude'`). Instalace přes nvm: ověř `nvm alias default` (globální balíčky jsou per verze Node), případně dej do `command` absolutní cestu. Pak ⟳ v panelu. |
| Agent: „! chyba“ u profilu | `<cli> --version` skončil chybou nebo nedoběhl do 10 s – text chyby je v tooltipu. Spusť příkaz v terminálu. |
| Agent se hned ukončí | Poslední výstup zůstane v jeho terminálu (např. chybějící přihlášení – přihlas se v terminálu agenta nebo v běžném terminálu, `claude` / `codex login`) a pak **Znovu**. |
| Docker: „Docker CLI není nainstalované“ / „Docker Desktop nemá zapnutou integraci pro tuto WSL distribuci“ | Docker Desktop → *Settings → Resources → WSL integration* → zapnout pro svou distribuci, nebo nainstalovat Docker Engine ve WSL. Pak ⟳ v panelu. Jiná cesta k CLI: `docker.command` v konfiguraci. |
| Docker: „Docker neběží“ | Spusť Docker Desktop ve Windows (případně `sudo service docker start` u Engine ve WSL) a počkej, až naběhne – panel se obnoví sám. |
| Docker: „Chybí práva k docker socketu“ | Engine ve WSL: `sudo usermod -aG docker $USER`, pak se odhlas/`wsl --shutdown` a restartuj backend (skupina se načte až v novém přihlášení). |
| Relace zmizely | Neběží tmux server: po `wsl --shutdown`, restartu Windows nebo `tmux kill-server` se relace neobnoví (jde o záměrné omezení). |

## Ověřené verze (2026-12-08)

Node.js 24.2.0, npm 12.2.3, tmux 3.4, git 2.43.0 (vyžadováno ≥ 2.26 kvůli `--pathspec-from-file`), ripgrep 14.1.1, Ubuntu 24.04.5.
Balíčky: monaco-editor 0.58.0, chokidar 5.0.0, picomatch 4.0.7, fastify 5.12.8, @fastify/static 11.0.0, ws 8.23.1, node-pty 1.1.0, zod 4.6.7, preact 10.29.8, @preact/signals 2.11.4, @xterm/xterm 6.0.0 (addon-fit 0.11.0, addon-unicode11 0.9.0, addon-web-links 0.12.0, addon-webgl 0.19.0), lucide-preact 1.88.0, vite 8.4.1, typescript 5.9.3, tsx 4.23.15, vitest 5.1.2, @playwright/test 1.64.0.
AI agenti: detekce dostupnosti a verze ověřena s Claude Code 2.1.339 a Codex 0.174.0 (interaktivní práce s nimi zatím jen ručně, viz `docs/acceptance.md`).
Docker: panel ověřen nad Docker Desktop 4.99.0 (engine 29.9.3) – jen čtení; zastavení ověřeno testy s falešným CLI.
Ukázka `examples/three-terrain`: three 0.187.0, @types/three 0.187.0, vite 8.4.1, typescript 5.9.3.

## Struktura

```text
shared/   sdílené typy, zod schémata protokolu, kódy chyb, normalizace cest
server/   Fastify + ws backend (auth, projekty, tmux, terminal manager, soubory, watcher, hledání, úlohy, náhled, Git, agenti, Docker, události)
client/   Preact UI (layout, xterm.js terminály, Explorer, Monaco editor, hledání, Problémy, úlohy, náhled, Výstup, Git, AI agenti, Docker)
examples/ three-terrain – samostatný ukázkový projekt Vite + Three.js s bridgem
scripts/  dev / token / sessions
tests/    unit, integration (reálný tmux/PTY), e2e (Playwright)
docs/     zadání, mockup, návrh, architektura, akceptační kritéria
```
