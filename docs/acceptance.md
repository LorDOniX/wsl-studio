# Akceptační kritéria – stav

Legenda: **✅ auto** = ověřeno automatickým testem · **🖐 ručně** = nutné ověřit uživatelem ve WSL/Windows · **⏳** = etapa ještě není implementovaná · **◐** = částečně

Stav k 2026-12-07 (etapy 0, 1 a 2).

## MVP

| Kritérium | Stav | Kde ověřeno / poznámka |
|---|---|---|
| Po instalaci ve WSL2 lze otevřít IDE v Chrome ve Windows na zdokumentované localhost adrese | 🖐 ručně | E2E běží v Chromiu uvnitř WSL. Přístup z Windows přes localhost forwarding (WSL v režimu `nat`) musí ověřit uživatel |
| Rozhraní odpovídá layoutu mockupu, panely mají měnitelnou velikost a viditelnost, stav UI se po reloadu obnoví | ✅ auto ◐ | `e2e: layout…` (splitter, skrytí náhledu, reload), `e2e: záložky přežijí reload`. Obsah náhledu a Gitu přibude v etapách 3 a 4 |
| Backend nepřijímá nepovolený Host/Origin ani neautorizované REST a WS požadavky | ✅ auto | `integration/security.test.ts`, `e2e: stránka z jiného localhost originu…` |
| Otevření povoleného projektu zobrazí složky a soubory; cesta mimo kořen (`../`, symlink) je odmítnuta | ✅ auto | `e2e: přidání projektu a Explorer…`, `integration/files: cesty mimo projekt…`, `unit/file-service` (symlink ven), `unit/project-service` |
| `src/main.ts` lze upravit v Monacu a uložit Ctrl+S | ✅ auto | `e2e: otevření v Monacu, úprava a Ctrl+S…` (ověřuje obsah na disku) |
| Externí změna se promítne do Exploreru/editoru, konflikt bez tichého přepsání | ✅ auto | `e2e: externí změna čistého souboru…`, `e2e: neuložený buffer + externí změna → konflikt…` (Ctrl+S v konfliktu disk nepřepíše, diff, přepsání jen po potvrzení), `e2e: soubor vytvořený zvenku…`, `integration/files: 409`. Změny z Windows na `/mnt/c` (polling) 🖐 ručně |
| V terminálu funguje `pwd`, `ls`, Unicode, ANSI, autocomplete, Ctrl+C, nano/vim | ✅ auto ◐ / 🖐 | auto: pwd, Unicode, ANSI, Ctrl+C (`integration/terminal.test.ts`, e2e). Ručně: Tab autocomplete, nano/vim/htop, kopírování a vkládání ve Windows Chrome |
| Dva terminály současně s nezávislým vstupem, výstupem a cwd | ✅ auto | integrace + e2e |
| Změna velikosti panelu aktualizuje PTY, TUI se nerozbije | ✅ auto ◐ / 🖐 | `stty size` po resize (integrace). Vizuálně vim/htop při tažení splitteru ověřit ručně |
| Dlouhý příkaz v tmux pokračuje po reloadu, zavření prohlížeče a restartu backendu; ruční ukončení ho korektně ukončí | ✅ auto | integrace (restart backendu, detach) + e2e (reload, restart serveru, běžící smyčka). Zavření prohlížeče se chová stejně jako odpojení WS |
| Po ztrátě WS je vidět skutečný stav a reconnect neodešle předchozí příkaz znovu | ✅ auto | e2e (`once.txt` po reloadu a restartu obsahuje jediný řádek), integrace (reconnect). Klient vstup během výpadku zahazuje |
| `npm run dev` projektu, preview, HMR | ⏳ | etapa 3 |
| Stop ukončí jen danou úlohu | ⏳ | etapa 3 |
| Cizí preview origin nemůže číst API ani otevřít WS | ✅ auto | e2e s reálnou stránkou na jiném localhost portu (GET zablokován, POST text/plain odmítnut, WS odmítnut) |
| Chybějící node-pty, tmux, projekt, port nebo pád dev serveru je srozumitelně oznámen | ◐ | node-pty, tmux a rg: health, stavová lišta, uvítací obrazovka, log při startu. Obsazený port backendu: hláška při startu. Neexistující projekt: označen „nedostupný“. Dev server ⏳ etapa 3 |

## v1

| Kritérium | Stav |
|---|---|
| Git panel (status, diff, stage/unstage, commit) | ⏳ etapa 4 |
| Git s názvy obsahujícími mezery, pomlčky, češtinu | ⏳ etapa 4 |
| Codex a Claude Code v samostatných relacích | ⏳ etapa 5 (Codex v tomto prostředí není nainstalován) |
| Odpojení agenta nepřeruší tmux relaci | ◐ mechanismus je stejný jako u shellových relací (✅ auto), agentní profily ⏳ |
| Přepínání projektů nemíchá relace, editory, Git ani preview | ◐ relace a editorové záložky jsou vázané na projekt (záložky a rozbalení stromu se ukládají per projekt); automatický test přepínání dvou projektů zatím chybí. Git a preview ⏳ |
| Velké množství výstupu nezpůsobí neomezený růst paměti | ✅ auto ◐ | flow control (ACK + pause/resume, limit fronty WS). Test `seq 1 200000`. Souborové změny: dávky s limitem 500 → `fs-resync` (integrace, 700 souborů). Zátěžový test velkého repozitáře ⏳ etapa 6 |
| README: instalace, spuštění, konfigurace, potíže, bezpečnost, ukončení relací | ✅ (pro etapy 0–2) |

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
