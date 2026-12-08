# Nice to have – odložené funkce

Funkce, které nejsou součástí v1 a zatím se nedělají. Každá má poznámku, proč je odložená a jak by se dala udělat.

## Debugger (Debug Adapter Protocol)

Zadání: „funkční debugger patří do pozdější fáze (DAP)“; v1 má záložku **Ladění** neaktivní s vysvětlením.

Návrh pro Node.js / TypeScript:

- Spouštět úlohu nebo skript s `--inspect=127.0.0.1:0` (port z výpisu „Debugger listening on ws://…“), případně připojit se k běžícímu procesu z úloh.
- Backend jako prostředník DAP: `js-debug` (debug adapter z VS Code, samostatný balíček `@vscode/js-debug`) nebo přímo Chrome DevTools Protocol přes WebSocket; prohlížeč nikdy nedostane přímý přístup na inspector port (stejná pravidla jako ostatní WS: ticket, Origin).
- UI: breakpointy v okraji Monaca (perzistentní per projekt), krokování (continue / step over / into / out), zásobník volání, proměnné a scope, watch výrazy, konzole debuggeru; source mapy pro TS a Vite.
- Bezpečnost: inspector dovoluje spustit libovolný kód v procesu → jen loopback, náhodný port, žádné předávání portu do náhledu.
- Odhad: velký kus práce (samostatná etapa), testy s ukázkovým Node skriptem a s Vite dev serverem.

## Language servery (LSP)

Zadání: „LSP a plnohodnotná projektová diagnostika TypeScriptu, dalších jazyků“ jsou mimo v1. Mezikrok v1+: Monaco načítá deklarace z `node_modules` a nastavení z `tsconfig.json` (viz README – IntelliSense), ale pořád jde o worker v prohlížeči bez znalosti celého projektu.

Návrh:

- TypeScript: `typescript-language-server` (nebo přímo `tsserver`) na backendu per projekt, spouštěný z `node_modules` projektu, komunikace přes WebSocket (`/ws/lsp/:projectId`, ticket) a `monaco-languageclient`.
- Funkce: plná diagnostika projektu (nahradí tlačítko tsc), přejít na definici přes soubory, najít reference, přejmenování symbolu napříč projektem (zápis přes revize souborů jako u nahrazování), organizace importů, rychlé opravy.
- Další jazyky stejným mechanismem (např. `pyright`, `bash-language-server`, `vscode-css/html/json-languageserver`), vždy jen z konfigurace – žádné stahování binárek za běhu.
- Limity: počet běžících serverů, ukončení po nečinnosti, paměť (tsserver na velkém monorepu snadno 1–2 GB).
- Odhad: velký kus práce; nejdřív TypeScript.

## Vědomě vynechané (není plán)

- **Pauza agenta** – Claude Code ani Codex nemají podporovaný mechanismus pauzy; SIGSTOP by zmrazil TUI i rozpracovaná síťová spojení (timeouty API). Zadání připouští pause/resume jen „při podporovaném a bezpečně definovaném mechanismu“. Dostupné je *Přerušit* (Esc) a *Odpojit*.
- **Přiřazení změn konkrétnímu agentovi** – bez strukturovaných událostí z CLI by šlo o odhad; zadání vymyšlenou atribuci zakazuje. Pro jednoznačné oddělení změn lze agenta spustit v projektu nad vlastním `git worktree`.
- **Force push** – neimplementuje se (ani `--force-with-lease`); patří do terminálu.

## Známé problémy

- **Úloha občas skončí s „ukončeno s kódem ?“** (zjištěno 2026-12-08): tmux 3.4 u některých krátkých procesů označí panel za mrtvý (`pane_dead=1`), ale `pane_dead_status` už nikdy nedoplní. Reprodukováno i mimo IDE (`tmux new-session … bash -c 'exec "$0" "$@"' npm run fail ; set remain-on-exit on` → zhruba 25–40 % běhů bez kódu; přímé `npm run fail` nebo `bash -lic … node` 0/12). Stav `failed` je správně, chybí jen číslo kódu. Kvůli tomu je nestabilní test `integration/runs.test.ts` „nenulový kód → failed“. Možná oprava: spouštět příkaz úlohy přes obal, který kód sám zapíše (např. `@wsls_exit` přes `tmux set-option -p`), a `pane_dead_status` brát jen jako zálohu.
