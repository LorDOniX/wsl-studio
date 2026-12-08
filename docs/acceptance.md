# Akceptační kritéria – stav

Legenda: **✅ auto** = ověřeno automatickým testem · **🖐 ručně** = nutné ověřit uživatelem ve WSL/Windows · **⏳** = etapa ještě není implementovaná · **◐** = částečně

Stav k 2026-12-08 (etapy 0–3 = MVP, etapy 0–6 = v1: Git, AI agenti, stabilizace; plus doplňky po v1).

## MVP

| Kritérium | Stav | Kde ověřeno / poznámka |
|---|---|---|
| Po instalaci ve WSL2 lze otevřít IDE v Chrome ve Windows na zdokumentované localhost adrese | 🖐 ručně | E2E běží v Chromiu uvnitř WSL. Přístup z Windows přes localhost forwarding (WSL v režimu `nat`) musí ověřit uživatel |
| Rozhraní odpovídá layoutu mockupu, panely mají měnitelnou velikost a viditelnost, stav UI se po reloadu obnoví | ✅ auto ◐ | `e2e: layout…` (splitter, skrytí náhledu, reload), `e2e: záložky přežijí reload`, náhled s úlohou (`e2e/run.spec.ts`), Git panel v railu i spodní záložce (`e2e/git.spec.ts`) |
| Backend nepřijímá nepovolený Host/Origin ani neautorizované REST a WS požadavky | ✅ auto | `integration/security.test.ts`, `e2e: stránka z jiného localhost originu…` |
| Otevření povoleného projektu zobrazí složky a soubory; cesta mimo kořen (`../`, symlink) je odmítnuta | ✅ auto | `e2e: přidání projektu a Explorer…`, `integration/files: cesty mimo projekt…`, `unit/file-service` (symlink ven), `unit/project-service` |
| `src/main.ts` lze upravit v Monacu a uložit Ctrl+S | ✅ auto | `e2e: otevření v Monacu, úprava a Ctrl+S…` (ověřuje obsah na disku) |
| Externí změna se promítne do Exploreru/editoru, konflikt bez tichého přepsání | ✅ auto | `e2e: externí změna čistého souboru…`, `e2e: neuložený buffer + externí změna → konflikt…` (Ctrl+S v konfliktu disk nepřepíše, diff, přepsání jen po potvrzení), `e2e: soubor vytvořený zvenku…`, `integration/files: 409`. Změny z Windows na `/mnt/c` (polling) 🖐 ručně |
| V terminálu funguje `pwd`, `ls`, Unicode, ANSI, autocomplete, Ctrl+C, nano/vim | ✅ auto ◐ / 🖐 | auto: pwd, Unicode, ANSI, Ctrl+C (`integration/terminal.test.ts`, e2e). Ručně: Tab autocomplete, nano/vim/htop, kopírování a vkládání ve Windows Chrome |
| Dva terminály současně s nezávislým vstupem, výstupem a cwd | ✅ auto | integrace + e2e |
| Změna velikosti panelu aktualizuje PTY, TUI se nerozbije | ✅ auto ◐ / 🖐 | `stty size` po resize (integrace). Vizuálně vim/htop při tažení splitteru ověřit ručně |
| Dlouhý příkaz v tmux pokračuje po reloadu, zavření prohlížeče a restartu backendu; ruční ukončení ho korektně ukončí | ✅ auto | integrace (restart backendu, detach) + e2e (reload, restart serveru, běžící smyčka). Zavření prohlížeče se chová stejně jako odpojení WS |
| Po ztrátě WS je vidět skutečný stav a reconnect neodešle předchozí příkaz znovu | ✅ auto | e2e (`once.txt` po reloadu a restartu obsahuje jediný řádek), integrace (reconnect). Klient vstup během výpadku zahazuje |
| `npm run dev` projektu, preview, HMR | ✅ auto ◐ / 🖐 | `e2e/run.spec.ts`: spuštění Vite projektu z ▶, detekce adresy a „Použít pro náhled“, náhled v iframe, HMR po Ctrl+S v Monacu (text v iframe se změní bez reloadu stránky). `e2e/three.spec.ts`: `examples/three-terrain` se skutečnými statistikami z `renderer.info` a ovládáním kamery. Integrace: stavy, readiness, log. Náhled v **Chrome ve Windows** (forwarding portu dev serveru) 🖐 ručně |
| Stop ukončí jen danou úlohu | ✅ auto | `integration/runs: Stop eskaluje SIGTERM a SIGKILL jen na strom úlohy` (server ignorující SIGINT/SIGTERM/SIGHUP s dítětem a vnukem; procesy mimo strom přežijí), `unit/runs: recyklované PID se nezabije`, `e2e: Stop ukončí dev server a uvolní port` |
| Cizí preview origin nemůže číst API ani otevřít WS | ✅ auto | e2e s reálnou stránkou na jiném localhost portu (GET zablokován, POST text/plain odmítnut, WS odmítnut) |
| Chybějící node-pty, tmux, projekt, port nebo pád dev serveru je srozumitelně oznámen | ✅ auto ◐ | node-pty, tmux a rg: health, stavová lišta, uvítací obrazovka, log při startu. Obsazený port backendu: hláška při startu. Neexistující projekt: označen „nedostupný“. Úlohy (integrace): chybějící `package.json`/skript, obsazený port náhledu (`409` + dotaz „Spustit přesto“), port IDE odmítnut, pád dev serveru → `failed` s kódem + notifikace + Výstup, port neodpovídá → varování, stránka s `X-Frame-Options` → „nelze vložit“. Texty v UI pro tyto stavy jsou ověřené jen zčásti (e2e: neběží) |

## v1

| Kritérium | Stav |
|---|---|
| Git panel (status, diff, stage/unstage, commit) | ✅ auto – `integration/git.test.ts` (status všech sekcí, diff index/HEAD/pracovní strom/nový/smazaný/binární/přejmenovaný/konflikt, stage/unstage, commit, větve, fetch/pull/push s lokálním remote, přihlášení → 403, podadresář repa, merge konflikt), `e2e/git.spec.ts` (UI: dekorace, DiffEditor, zaškrtávátka, commit, nová větev, push -u, dialog přihlášení → terminál). Skutečný GitHub/GitLab remote s SSH/HTTPS přihlášením 🖐 ručně |
| Git s názvy obsahujícími mezery, pomlčky, češtinu | ✅ auto – `a b.ts`, `-dash.ts`, `čeština.ts`, `nový soubor.ts`, `x*.ts` (doslovně, ne jako vzor), větev `feature/č-1` (integrace + e2e) |
| Codex a Claude Code v samostatných relacích | ✅ auto ◐ / 🖐 – mechanismus ověřen s falešným CLI (`integration/agents.test.ts`, `e2e/agents.spec.ts`: samostatná tmux relace na agenta, kořen projektu, argumenty z profilu, přerušení Esc, konec s kódem, znovu spustit, restart backendu). Detekce skutečných CLI ověřena (Claude Code 2.1.339, Codex 0.174.0). **Interaktivní práce se skutečným Claude Code a Codexem 🖐 ručně** (body 21–25 níže) |
| Odpojení agenta nepřeruší tmux relaci; změny na disku se objeví v Exploreru a Git panelu | ✅ auto – odpojení klienta agenta (`integration/agents.test.ts`: proces běží dál, stav `detached`), změny zvenku v Exploreru, Git panelu (`e2e/git.spec.ts`) a v panelu agentů bez atribuce (`e2e/agents.spec.ts`). Se skutečným agentem 🖐 ručně |
| Přepínání projektů nemíchá relace, editory, Git ani preview | ✅ auto ◐ – `e2e/stage6.spec.ts`: dva projekty, přepínání tam a zpět – terminály (filtr „Tento projekt“), záložky editoru, počet Git změn a větev, Problémy (tsc), Výstup a výsledky hledání patří vždy aktivnímu projektu. Náhled při přepínání dvou současně běžících dev serverů automaticky ověřen není (náhled je vázaný na úlohu projektu, `e2e/run.spec.ts`) |
| Velké množství výstupu nebo souborových změn nezpůsobí neomezený růst paměti; chyby mají recovery scénář | ✅ auto – `npm run test:stress` (měřeno 2026-12-08 na produkčním buildu): 500 MB výstupu `yes` v terminálu → RSS backendu +24 MB (108 → 132 MB), terminál dál reaguje; pomalý klient bez ACK dostane 2 MB a server čtení pozastaví (RSS beze změny), nové okno relaci normálně převezme; 10 000 souborů najednou → 8× `fs-resync`, 0 jednotlivých událostí, RSS +94 MB (chokidar sleduje nové soubory), Git status s 10 000 nesledovanými soubory 0,1 s (seznam zkrácen na 5 000), hledání v obsahu 0,1 s (limit 1 000 shod); 4 vlny vytvoření a smazání 10 000 souborů → paměť se po 2. vlně ustálí (364 → 368 → 368 MB). Recovery: `fs-resync` → klient znovu načte strom a otevřené soubory, reconnect terminálu a událostí |
| README: instalace, spuštění, konfigurace, potíže, bezpečnost, ukončení relací | ✅ (etapy 0–6) |

## Doplňky po v1

| Funkce | Stav |
|---|---|
| Zahodit změny (sledované `git restore`, nesledované do koše IDE) | ✅ auto – `integration/git-destructive.test.ts`, `e2e/git-destructive.spec.ts` (potvrzení s výčtem, zrušení nic nezmění, soubor obnoven, nesledovaný v `state/trash/…`) |
| Stash (uložit i s nesledovanými, apply/pop, smazat s potvrzením, ověření hashe) | ✅ auto – integrace (včetně projektu v podadresáři `sub [*]`) + e2e |
| Srovnat s remote (`reset --hard @{upstream}`): náhled, záloha do stash, nesledované do koše, odmítnutí při změně stavu | ✅ auto – integrace + e2e (ztracený commit v náhledu, záložní stash, předchozí HEAD v hlášce, po srovnání tlačítko neaktivní) |
| Nahrazování v souboru (Ctrl+H) a v projektu (náhled, vynechání, potvrzení, přeskočení změněných a neuložených souborů) | ✅ auto – `unit/replace.test.ts`, `integration/replace.test.ts`, `e2e/replace.spec.ts`. Regexy, které se v JS chovají jinak než v rg, se přeskočí (ověřeno na `(?P<…>)` → 400 a na změněném souboru) |
| Kontrola typů jako `tsc -b` (composite / solution), nic se nezapíše | ✅ auto – `integration/stage6.test.ts` (composite s chybou v referencujícím i upstream projektu, Vite solution), `e2e/replace.spec.ts` (UI). Ve skutečném monorepu porovnat s `npx tsc -b` 🖐 ručně (bod 29) |
| Typy z node_modules a volby z tsconfigu v Monacu | ✅ auto – `integration/typings.test.ts`, `e2e/typings.spec.ts` (chyba typu z knihovny, `paths` alias, hover). Velký skutečný projekt (výkon, úplnost) 🖐 ručně (bod 30) |
| Panel Docker: stav démona, běžící kontejnery s porty, detail, zastavení s potvrzením | ✅ auto – `integration/docker.test.ts`, `e2e/docker.spec.ts` s falešným CLI (stavy ok/neběží/bez práv/chybí, zastavení jen po potvrzení, hodnoty proměnných prostředí se neposílají). Nad skutečným Docker Desktopem ověřeno jen čtení (seznam a detail); zastavení skutečného kontejneru 🖐 ručně (bod 33) |

## Ruční kontrolní seznam (WSL + Windows)

1. `npm run build && npm start` a otevřít vypsaný odkaz v **Chrome ve Windows**.
2. Přidat projekt z `~/projekty`, otevřít terminál, spustit `vim` a `htop`, táhnout splittery a zkontrolovat, že se TUI správně překreslí.
3. Zkusit Tab doplňování, šipky a historii, Ctrl+C, Ctrl+D, Ctrl+Z a `fg`.
4. Kopírovat výběrem a Ctrl+C, vložit Ctrl+V víceřádkový text (bracketed paste).
5. Spustit `ping localhost`, zavřít kartu, otevřít znovu a ověřit, že ping pořád běží.
6. Ctrl+C na `npm start`, znovu spustit, otevřít `npm run token` odkaz (nebo jen obnovit stránku, cookie platí) a ověřit, že ping pořád běží.
7. Otevřít IDE ve dvou oknech: druhé má být „Pouze sledování“. Vyzkoušet „Převzít vstup“.
8. Otevřít soubor ve skutečném projektu, upravit ho a v terminálu spustit `git stash` (nebo nechat soubor upravit agentem). Má se ukázat banner konfliktu. Vyzkoušet *Porovnat* a *Načíst z disku*.
9. Otevřít projekt na `/mnt/c/…`: stavová lišta ukáže „polling“. Změna souboru z Windows editoru se do ~1–2 s projeví v Exploreru i v editoru.
10. Ověřit, že zkratky Ctrl+S a Ctrl+P v Chrome ve Windows nespustí ukládání nebo tisk stránky.
11. `cd examples/three-terrain && npm install`, v IDE přidat projekt `wsl-studio/examples/three-terrain`, ▶ `dev`, nastavit port náhledu 5174. V **Chrome ve Windows** se má zobrazit ostrov se statistikami (FPS, trojúhelníky 51 202) a tlačítky kamery.
12. Upravit `COLORS` v `src/terrain.ts`, Ctrl+S: náhled se aktualizuje přes HMR bez reloadu IDE.
13. Otevřít náhled v nové kartě Windows Chrome (ikona ↗): `http://localhost:5174/` musí fungovat (localhost forwarding portu dev serveru).
14. Spustit dev server ručně v terminálu IDE (`npm run dev`) a pak ▶: IDE má nahlásit obsazený port a nic neukončit.
15. Stop: dev server skončí, port se uvolní (`ss -ltn | grep 5174`), ostatní terminály a procesy běží dál.
16. Restartovat backend (`Ctrl+C` na `npm start`, znovu `npm start`) při běžící úloze: úloha běží dál, náhled se znovu zobrazí a Stop funguje.
17. Otevřít skutečný projekt s Git repozitářem (ne jen testovací): změnit soubor, zkontrolovat písmeno v Exploreru, porovnání, stage, commit. `git log` v terminálu musí ukázat commit se zadanou zprávou a tvou identitou.
18. Push/pull na skutečný remote (GitHub/GitLab) přes SSH i HTTPS. Bez přihlášení se má objevit dialog „Vyžaduje přihlášení“ a nabídnutý terminál s předvyplněným příkazem; po přihlášení v terminálu má akce z panelu projít.
19. Spustit v terminálu `git checkout -b x` nebo nechat soubory změnit agentem: Git panel a stavová lišta se aktualizují bez ručního obnovení.
20. Projekt na `/mnt/c/…` s repozitářem: status funguje (pomaleji), případná hláška o `safe.directory` je srozumitelná.
21. Panel **AI agenti**: u Claude Code a Codex má být „✓ <verze>“. Pokud CLI chybí, má být „✕ nenainstalováno“ a spuštění nejde.
22. Spustit **Claude Code** v projektu: v terminálu agenta se objeví jeho TUI (případně dotaz na důvěryhodnost složky a přihlášení – odpovídá se přímo v terminálu). Zadat úkol, který mění soubor; potvrzovací dotazy CLI se musí objevit jako obvykle (IDE je neobchází). Změněný soubor se objeví v Exploreru, v Gitu a v „Změny v projektu“.
23. Během generování odpovědi kliknout **Přerušit**: Claude Code přeruší odpověď a běží dál. Totéž s **Codexem**.
24. Zavřít kartu prohlížeče během práce agenta, otevřít znovu: agent pracoval dál, výstup je v terminálu. Restart backendu (`npm start`) agenta neukončí.
25. Ukončit CLI (např. `/exit`): stav „proces skončil (kód 0)“, záznam ve Výstupu, **Znovu** spustí CLI ve stejné relaci. **Ukončit** s potvrzením relaci zruší.
26. **Hledání v obsahu** (Ctrl+Shift+F) ve skutečném větším projektu: výsledky do ~1 s, klik vybere shodu v editoru, regex a globy fungují. V Chrome ve Windows ověřit, že Ctrl+Shift+F nezachytí prohlížeč.
27. **Problémy → Kontrola TypeScriptu** ve skutečném projektu (např. Vite šablona se `tsconfig.app.json` + `tsconfig.node.json`): počet chyb odpovídá `npx tsc -b` / `npx tsc --noEmit -p …` v terminálu.
28. **Výstup → Backend:** po akcích (nový terminál, úloha, git) přibývají záznamy; žádný záznam neobsahuje token (např. po `git push` na remote s tokenem v URL).
29. **Problémy → Kontrola TypeScriptu** v monorepu s `composite` referencemi: výchozí volba `tsconfig.json (tsc -b)`, výsledek odpovídá `npx tsc -b` v terminálu; `git status` po kontrole neukáže žádné nové soubory (`.tsbuildinfo`, `dist`).
30. **IntelliSense** ve skutečném projektu (např. React + Vite): po otevření `.tsx` souboru Problémy ukážou „IntelliSense: typy z N balíčků“; hover nad komponentou/funkcí z knihovny ukáže její typ, doplňování nabízí členy knihovny, `@/…` aliasy z tsconfigu fungují pro otevřené soubory. Velikost a čas načtení (Výstup → Backend, zdroj `typings`) jsou rozumné.
31. **Nahrazování** v projektu: Ctrl+Shift+H, náhrada v několika souborech, `git diff` v terminálu ukáže jen očekávané změny; soubor s neuloženou změnou v editoru se přeskočí.
32. **Srovnat s remote** na skutečné větvi s lokálním commitem navíc: náhled ho ukáže, po srovnání `git reflog` obsahuje předchozí HEAD a záložní stash je v *Stash*.
33. **Docker**: s běžícím Docker Desktopem ikona velryby → „Běží · Docker Desktop …“, seznam odpovídá `docker ps`, odkaz na port otevře službu v nové kartě. Spustit pokusný kontejner `docker run -d --rm --name wsls-pokus -p 8099:80 nginx`, v detailu **Zastavit** → dialog upozorní na `--rm`, po potvrzení kontejner zmizí ze seznamu i z `docker ps`. Ukončit Docker Desktop: panel do ~5 s ukáže „Docker neběží“, po spuštění se sám vrátí.
