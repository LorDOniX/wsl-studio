# Akceptační kritéria – stav

Legenda: **✅ auto** = ověřeno automatickým testem · **🖐 ručně** = nutné ověřit uživatelem ve WSL/Windows · **⏳** = etapa ještě není implementovaná · **◐** = částečně

Stav k 2026-12-07 (etapy 0 a 1).

## MVP

| Kritérium | Stav | Kde ověřeno / poznámka |
|---|---|---|
| Po instalaci ve WSL2 lze otevřít IDE v Chrome ve Windows na zdokumentované localhost adrese | 🖐 ručně | E2E běží v Chromiu uvnitř WSL. Přístup z Windows přes localhost forwarding (WSL v režimu `nat`) musí ověřit uživatel |
| Rozhraní odpovídá layoutu mockupu, panely mají měnitelnou velikost a viditelnost, stav UI se po reloadu obnoví | ✅ auto ◐ | `e2e: layout…` (splitter, skrytí náhledu, reload). Obsah editoru, náhledu a Gitu přibude v dalších etapách |
| Backend nepřijímá nepovolený Host/Origin ani neautorizované REST a WS požadavky | ✅ auto | `integration/security.test.ts`, `e2e: stránka z jiného localhost originu…` |
| Otevření povoleného projektu zobrazí složky a soubory; cesta mimo kořen (`../`, symlink) je odmítnuta | ◐ | Odmítání traversal/symlinků při registraci projektu: `unit/project-service.test.ts`. Strom souborů přibude v etapě 2 ⏳ |
| `src/main.ts` lze upravit v Monacu a uložit Ctrl+S | ⏳ | etapa 2 |
| Externí změna se promítne do Exploreru/editoru, konflikt bez tichého přepsání | ⏳ | etapa 2 |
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
| Přepínání projektů nemíchá relace, editory, Git ani preview | ◐ relace jsou vázané na projekt a filtr „Tento projekt / Všechny“ označí cizí relace. Zbytek ⏳ |
| Velké množství výstupu nezpůsobí neomezený růst paměti | ✅ auto ◐ | flow control (ACK + pause/resume, limit fronty WS). Test `seq 1 200000`. Zátěž souborovými změnami ⏳ |
| README: instalace, spuštění, konfigurace, potíže, bezpečnost, ukončení relací | ✅ (pro etapy 0–1) |

## Ruční kontrolní seznam (WSL + Windows)

1. `npm run build && npm start` a otevřít vypsaný odkaz v **Chrome ve Windows**.
2. Přidat projekt z `~/projekty`, otevřít terminál, spustit `vim` a `htop`, táhnout splittery a zkontrolovat, že se TUI správně překreslí.
3. Zkusit Tab doplňování, šipky a historii, Ctrl+C, Ctrl+D, Ctrl+Z a `fg`.
4. Kopírovat výběrem a Ctrl+C, vložit Ctrl+V víceřádkový text (bracketed paste).
5. Spustit `ping localhost`, zavřít kartu, otevřít znovu a ověřit, že ping pořád běží.
6. Ctrl+C na `npm start`, znovu spustit, otevřít `npm run token` odkaz (nebo jen obnovit stránku, cookie platí) a ověřit, že ping pořád běží.
7. Otevřít IDE ve dvou oknech: druhé má být „Pouze sledování“. Vyzkoušet „Převzít vstup“.
