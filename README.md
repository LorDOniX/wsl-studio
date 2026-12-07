# WSL Studio

Lokální webové IDE, které běží uvnitř WSL2 a otevírá se v prohlížeči ve Windows na `localhost`. Pracuje se skutečnými soubory a procesy WSL; terminály jsou skutečné Linuxové PTY v relacích `tmux`, které přežijí reload stránky, zavření prohlížeče i restart backendu.

- Zadání: [`docs/WSL-Studio-zadani.md`](docs/WSL-Studio-zadani.md), vizuální předloha [`docs/WSL-Studio-vizualizace.png`](docs/WSL-Studio-vizualizace.png)
- Návrh implementace: [`docs/navrh-implementace.md`](docs/navrh-implementace.md)
- Architektura: [`docs/architecture.md`](docs/architecture.md)
- Stav akceptačních kritérií: [`docs/acceptance.md`](docs/acceptance.md)

## Stav

| Etapa | Obsah | Stav |
|---|---|---|
| 0 – Základ | repo, backend, sdílené typy, layout, autentizace | **hotovo** |
| 1 – Terminál | xterm.js, node-pty, WS, tmux, reconnect, více relací | **hotovo** |
| 2 – Soubory/editor | Explorer, Monaco, watcher, konflikty | čeká |
| 3 – Run/preview | npm skripty, preview, HMR | čeká |
| 4 – Git | status, diff, stage, commit | čeká |
| 5 – Agenti | Codex, Claude Code | čeká |
| 6 – Stabilizace | hledání, Problémy, Výstup, zátěž | čeká |

Ovládací prvky dalších etap jsou v UI vidět (podle mockupu), ale jsou neaktivní a tooltip uvádí, ve které etapě přibudou.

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
| `npm run typecheck` | typová kontrola všech balíčků |

Ctrl+C na `npm start` / `npm run dev` ukončí jen backend. Terminálové relace v tmux běží dál a po dalším startu se k nim znovu připojíš.

## Konfigurace

`~/.config/wsl-studio/config.json` se vytvoří při prvním startu:

```json
{
  "schemaVersion": 1,
  "projectRoots": ["~/projekty", "~/projects"],
  "port": 4170,
  "shell": "",
  "limits": { "maxSessionsPerProject": 20, "maxSessionsTotal": 60, "maxClientsPerSession": 4 }
}
```

- `projectRoots` – jediné adresáře, ze kterých lze přidat projekt. Neexistující kořeny se v UI zobrazí jako nedostupné. Aplikace nic jiného neprohledává.
- `shell` – prázdné znamená `$SHELL`, případně `/bin/bash`. Shell se spouští jako login shell, takže se načte nvm, PATH apod.
- Po změně konfigurace restartuj backend.

Stav (`~/.local/state/wsl-studio/`, adresář `0700`, soubory `0600`) obsahuje `projects.json`, `sessions.json`, `auth.json` (jen SHA-256 hashe session), `bootstrap.json`, `bootstrap-url` a vygenerovaný `tmux.conf`.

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

## Bezpečnost

Webový terminál má plná oprávnění tvého WSL uživatele, včetně přístupu k `/mnt/c`, SSH klíčům a dalším přihlašovacím údajům. Proto:

- Backend i vývojový Vite naslouchají jen na `127.0.0.1`. Do LAN se nic neotevírá.
- **Host allowlist** (`localhost:<port>`, `127.0.0.1:<port>`) chrání proti DNS rebindingu.
- **Přihlášení:** jednorázový token se předává v URL fragmentu (`#`), takže neodchází v HTTP požadavcích, nezůstává v logu a po použití zmizí z adresního řádku. Následuje cookie `HttpOnly; SameSite=Strict`.
- **Mutační API:** vyžaduje přesný `Origin`, hlavičku `X-WSL-Studio: 1` a JSON. Cizí stránky, včetně náhledu na jiném localhost portu, tak nedokážou poslat ani jednoduchý POST. Server nevrací žádné CORS hlavičky.
- **`Sec-Fetch-Site`:** pokud prohlížeč posílá hodnotu jinou než `same-origin`/`none`, požadavek se odmítne. Platí i pro čtecí GET.
- **WebSocket:** před upgradem se kontroluje Host, přesný Origin, cookie a jednorázový ticket (30 s) vázaný na konkrétní relaci. Prohlížeč na WebSocket neaplikuje CORS a cookie by poslal i z jiného localhost portu, proto je ticket druhá nezávislá bariéra.
- **Hlavičky:** CSP s `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: no-referrer`.
- **Procesy:** spouštějí se výhradně jako `execFile`/`spawn` s polem argumentů a bez shellu. Neexistuje žádný obecný `exec` endpoint.
- **Prostředí:** shell v relacích nedostane proměnné backendu (`npm_*`, `WSL_STUDIO_*`, `NODE_OPTIONS`…). Tokeny ani prostředí se nelogují.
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
| `rg chybí` ve stavové liště | `sudo apt install ripgrep` (bude potřeba pro hledání v etapě 2/6) |
| Port 4170 je obsazený | Neběží už jiná instance? `ss -ltnp \| grep 4170`, případně `WSL_STUDIO_PORT=4180 npm start` |
| Přihlašovací odkaz nefunguje | Platí 10 minut a jen jednou: `npm run token` |
| Relace zmizely | Neběží tmux server: po `wsl --shutdown`, restartu Windows nebo `tmux kill-server` se relace neobnoví (jde o záměrné omezení). |

## Ověřené verze (2026-12-07)

Node.js 24.2.0, npm 12.2.3, tmux 3.4, git 2.43.0, ripgrep 14.1.1, Ubuntu 24.04.5.
Balíčky: fastify 5.12.8, @fastify/static 11.0.0, ws 8.23.1, node-pty 1.1.0, zod 4.6.7, preact 10.29.8, @preact/signals 2.11.4, @xterm/xterm 6.0.0 (addon-fit 0.11.0, addon-unicode11 0.9.0, addon-web-links 0.12.0, addon-webgl 0.19.0), lucide-preact 1.88.0, vite 8.4.1, typescript 5.9.3, tsx 4.23.15, vitest 5.1.2, @playwright/test 1.64.0.

## Struktura

```text
shared/   sdílené typy, zod schémata protokolu, kódy chyb, normalizace cest
server/   Fastify + ws backend (auth, projekty, tmux, terminal manager, události)
client/   Preact UI (layout, xterm.js terminály, výběr projektu)
scripts/  dev / token / sessions
tests/    unit, integration (reálný tmux/PTY), e2e (Playwright)
docs/     zadání, mockup, návrh, architektura, akceptační kritéria
```
