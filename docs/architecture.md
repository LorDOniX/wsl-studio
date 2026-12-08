# Architektura WSL Studio

Podrobný návrh všech etap je v [`navrh-implementace.md`](navrh-implementace.md). Tento dokument popisuje **implementovaný** stav (etapy 0–6 = v1 a doplňky po v1: zahodit změny, stash, srovnat s remote, nahrazování, `tsc -b`, typy z node_modules v Monacu).

## Procesy

```text
Windows Chrome/Edge ──HTTP/WS──► 127.0.0.1:4170  node server/dist/index.js  (Fastify + ws)
                                   │  REST /api/*, WS /ws/events, WS /ws/terminal/:id, statické UI
                                   ├─ node-pty ─► `tmux -L wsl-studio attach-session -t =wsls_<id>` (1 klient na okno)
                                   ├─ execFile ─► `tmux -L wsl-studio new-session | kill-session | list-sessions …`
                                   └─ spawn ─► `git …` (krátké procesy, bez shellu, vlastní skupina procesů kvůli timeoutu)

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
| `services/terminal-manager.ts` | relace (shell / run / agent), sladění s tmux včetně stavu procesu v panelu (`pane_dead`, kód, signál), WS klienti, role writer/observer, flow control, `respawn-pane`, `send-keys` |
| `services/pty-loader.ts` | líné načtení `node-pty` s čitelnou chybou |
| `services/health-service.ts` | verze nástrojů (tmux, git, rg, node-pty), distribuce |
| `services/path-guard.ts` | jediné místo pro převod relativní cesty na absolutní: normalizace, `realpath` uvnitř kořene, symlinky jen uvnitř projektu, zákaz zápisu do `.git` |
| `services/file-service.ts` | výpis adresáře, čtení (text/obrázek/binární/příliš velký, EOL, BOM), zápis s revizí (sha256) a atomickým přejmenováním, CRUD položek, zámek per soubor |
| `services/ignore.ts` | pravidla `files.hide`/`files.exclude` (picomatch), globy pro `rg` |
| `services/search-service.ts` | seznam souborů (`rg --files`, fallback průchod FS) s 5s cache, fuzzy hledání názvů; hledání v obsahu (`rg --json`, parser a náhledy řádků, limity, zrušení) |
| `services/tsc-service.ts` | kontrola typů: TypeScript z node_modules projektu (node resolution), režim `project` (`tsc --noEmit -p`, incremental cache v dočasném adresáři) a `build` (jako `tsc -b` přes `createSolutionBuilder` s výstupy v paměti – skript `node -e`), běh Node backendu bez shellu ve skupině procesů, parser `--pretty false`, poslední výsledek per projekt v paměti, zrušení |
| `services/replace-service.ts` | nahrazení v souborech z výsledku hledání: načtení přes `FileService`, náhrada po řádcích (`@wsls/shared` `replaceInText`), kontrola počtu shod proti rg, zápis s revizí; výsledek po souborech |
| `services/typings-service.ts` | typy pro Monaco: výsledné compilerOptions (`convertToTSConfig` přes TypeScript projektu, jinak surový tsconfig), BFS přes balíčky z `package.json` a `@types` a přes jejich `.d.ts` (relativní a holé importy, `/// <reference>`, `exports` s podmínkou `types`), jen uvnitř kořenů projektů, s limity |
| `services/trash.ts` | koš IDE (`<stateDir>/trash/<čas>-<projekt>/<cesta>`, rename s fallbackem kopie+smazání přes souborové systémy, úklid po 14 dnech) |
| `services/watcher-service.ts` | chokidar per projekt s ref-countem, dávky po 150 ms, >500 změn → `fs-resync`, polling na drvfs/9p, čekání na `ready` |
| `services/scripts.ts` | skripty z `package.json` (max 1 MB), detekce správce balíčků (lockfile → `packageManager` → npm), sestavení příkazu, detekce loopback URL z výstupu (bez ANSI, preferuje „Local“) |
| `services/process-tree.ts` | čtení `/proc/<pid>/stat` (ppid, starttime, stav), strom potomků, ověření identity procesu (PID + starttime, ne zombie), signály jen na zadaný seznam |
| `services/net-probe.ts` | test obsazenosti portu (TCP 127.0.0.1 a ::1), HTTP sonda na loopback, vyhodnocení `X-Frame-Options` a CSP `frame-ancestors` vůči originu IDE |
| `services/run-manager.ts` | konfigurace a běhy úloh (`runs.json`), start/restart/stop/zavření, smyčka sledování (500 ms), ring buffer Výstupu (300/projekt), obnova po restartu backendu |
| `services/output-log.ts` | panel Výstup: ring buffer 300 událostí na projekt (zdroje `run`, `git` a `agent`), událost `output` |
| `services/agent-manager.ts` | profily agentů z `config.json`, dostupnost CLI v login shellu (`command -v` + `--version`, cache 60 s, timeout 10 s se zabitím skupiny), start agenta v relaci `kind: agent`, restart po konci CLI, přerušení klávesami z profilu, události do Výstupu (konec s kódem, ukončení) |
| `services/git.ts` | `runGit` (spawn, prostředí bez interaktivních dotazů, limit výstupu, timeout se zabitím skupiny), parser `status --porcelain=v2 -z`, převod chyb gitu na srozumitelné chyby API |
| `services/git-service.ts` | repozitář vs. projekt (`rev-parse --show-prefix`), status, diff (blob z HEAD/indexu, soubor z disku), stage/unstage/commit/fetch/pull/push/switch, fronta mutací per repozitář, sledování `.git` (HEAD, index, refs) → `changed` |
| `routes/git.ts` | `/api/projects/:id/git/{status,diff,branches}` (GET), `{stage,unstage,commit,fetch,pull,push,switch}` (POST) |
| `routes/problems.ts` | `GET/POST /api/projects/:id/problems/tsc` (`{configs?, mode?}`), `POST …/problems/tsc/cancel` |
| `routes/agents.ts` | `GET /api/agents/profiles[?refresh=1]`, `POST /api/projects/:id/agents` `{profileId, name?}`, `POST /api/agents/:id/interrupt`, `POST /api/agents/:id/restart` (ukončení a odpojení jsou společné s terminály) |
| `services/docker-service.ts` | panel Docker: `docker` CLI z konfigurace (`docker.command`) přes spawn bez shellu se sanitizovaným prostředím, timeout 10 s (stop 45 s), limit výstupu; klasifikace chyb (`missing`/`down`/`permission`/`error`), parser `docker ps` (porty, compose štítky), mapování `docker inspect` (bez hodnot env, redakce příkazu, cesty bind mountů Docker Desktopu), cache přehledu 1 s |
| `routes/docker.ts` | `GET /api/docker[?refresh=1]`, `GET /api/docker/containers/:ref`, `POST /api/docker/containers/:ref/stop` `{confirm: true}` |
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

## Git

1. **Repozitář:** při každém dotazu `git rev-parse --show-toplevel --show-prefix --absolute-git-dir --git-common-dir` z kořene projektu. Projekt může být podadresář repozitáře – cesty od klienta jsou vždy relativní k projektu a server k nim přidá prefix; položky statusu mimo projekt se klientovi posílají jen jako počty (`outside.staged/other`).
2. **Status:** `git status --porcelain=v2 --branch -z --untracked-files=all` s `GIT_OPTIONAL_LOCKS=0` (nezapisuje index). Nad 8 MB výstupu se opakuje s `--untracked-files=normal` (nesledované adresáře jako jedna položka). Seznamy max. 5000 položek (`truncated`). Probíhající operace se pozná podle souborů v gitDir (`MERGE_HEAD`, `rebase-merge`…).
3. **Diff** vrací dva texty pro Monaco DiffEditor (ne patch): blob přes `git cat-file blob HEAD:<cesta>` / `:<cesta>` (index), pracovní soubor přes path guard (symlink jako text cíle). Binární (NUL v prvních 8 KB) a > 2 MB se jen označí.
4. **Mutace** (add, restore --staged / rm --cached bez HEAD, commit, fetch, pull --ff-only, push [-u], switch [-c]) jsou serializované per gitDir. Cesty jdou přes `--pathspec-from-file=- --pathspec-file-nul` (žádný limit délky příkazu, žádná interpretace), zpráva commitu přes stdin. Po každé mutaci (i neúspěšné) se pošle `git-changed`; chyby a výsledky síťových operací jdou do Výstupu.
5. **Prostředí gitu:** sanitizované prostředí backendu bez `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_ASKPASS`, `SSH_ASKPASS`, `VSCODE_GIT_*`; navíc `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `GIT_EDITOR=:`, `GIT_MERGE_AUTOEDIT=no`, `GIT_LITERAL_PATHSPECS=1`, `LC_ALL=C.UTF-8` (anglické hlášky kvůli rozpoznání chyb) a u síťových operací `GIT_SSH_COMMAND="<původní nebo ssh> -o BatchMode=yes"`. Stdin je zavřený, takže git se nemůže na nic ptát. Timeout 30 s, síť 120 s, commit 5 min (hooky); po timeoutu SIGTERM a SIGKILL celé skupině procesů.
6. **Chyby:** přihlášení → `403 GIT_AUTH_REQUIRED` (ne 401, to by klienta odhlásilo), `index.lock` → `GIT_LOCKED`, chybějící identita → `GIT_IDENTITY_MISSING`, nic k commitu → `NOTHING_TO_COMMIT`, bez upstreamu → `GIT_NO_UPSTREAM`, odmítnutý push / rozejité větve / změny přepsané merge nebo checkoutem → `GIT_FAILED` s vysvětlením. Text gitu je v `details.output`.
7. **Sledování:** při `subscribe` projektu se (ref-count, zavření 30 s po posledním odběru) spustí chokidar nad gitDir (jen přímé soubory: HEAD, index, MERGE_HEAD, packed-refs…; bez `objects`, `logs`, `*.lock`) a `refs/` (u worktree v common dir). Změny se sdruží (300 ms) do `git-changed`. Vznikne-li repozitář až později (`git init`), sledování se spustí při nejbližším dotazu na status.
8. **Klient** si status načte po `subscribed`/`fs-resync`, 150 ms po `git-changed`, 500 ms po `fs` dávce, při `focus` okna a po každé operaci (souběžné požadavky se sloučí).
9. **Destruktivní operace** (vše `confirm: true`, serializované per gitDir):
    - *Zahodit změny* `POST …/git/discard {paths}` – klasifikace podle aktuálního statusu: konflikt → 409, nesledované → `Trash.move` (cesta přes `PathGuard.resolveExistingForWrite`, symlink se přesune jako odkaz), nepřipravené → `git restore --worktree --pathspec-from-file`; nic z toho → 409.
    - *Stash* `GET …/git/stashes` (`stash list --format=%H%x00%gd%x00%gs%x00%cI`), `POST …/git/stash {message?, includeUntracked}` (u podadresáře `-- :(literal)<prefix>` s vypnutým `GIT_LITERAL_PATHSPECS` – s ním `stash -u` nesledované soubory uloží, ale nesmaže), `…/stash/apply {index, hash, pop}`, `…/stash/drop`; index a hash se ověří proti `stash list` (jinak `409 STATE_CHANGED`).
    - *Srovnat s remote* `GET …/git/reset-preview` (větev, upstream, `rev-parse HEAD @{upstream}`, `log @{upstream}..HEAD`, změněné a nesledované soubory) a `POST …/git/reset-upstream {head, upstreamHash, backup, removeUntracked}`: ověří, že HEAD i upstream odpovídají náhledu (`409 STATE_CHANGED`), volitelně záložní `stash push` (se zprávou), `reset --hard <upstreamHash>`, volitelně nesledované do koše; předchozí HEAD do Výstupu.
10. **Přihlášení:** při `GIT_AUTH_REQUIRED` klient nabídne nový terminál s `prefill` (např. `git push`). Server příkaz jen vepíše (`tmux send-keys -l`, až se ustálí obsah panelu s promptem), Enter dá uživatel. `prefill` nesmí obsahovat řídicí znaky ani začínat `-`.

## AI agenti

1. **Profily** jsou výhradně z `config.json` (`agentProfiles`, zod schéma: `id` `[a-z0-9-]`, `command` bez řídicích znaků a nezačínající `-`, unikátní id; výchozí Claude Code a Codex). API přijímá jen `profileId`, nikdy příkaz.
2. **Dostupnost:** `<posix shell> -lic 'p=$(command -v -- "$0") || exit 127; printf …; exec "$0" "$@"' <command> <versionArgs…>` v sanitizovaném prostředí. Kód 127 bez nalezené cesty = `missing`, jiný nenulový kód nebo timeout = `error` (poslední řádek stderr bez hlášek interaktivního shellu), jinak `available` s první řádkou výstupu jako verzí. Nedostupný profil se před odmítnutím startu ověří znovu.
3. **Start:** `tmux new-session … -- <posix shell> -lic 'exec "$0" "$@"' <command> <args…>` v kořeni projektu, `remain-on-exit on`, volby `@wsls_kind=agent` a `@wsls_profile=<id>` (relace jdou obnovit i bez `sessions.json`). Prostředí je sanitizované stejně jako u terminálů, navíc bez proměnných rodičovské relace Claude Code (`CLAUDECODE`, `CLAUDE_CODE_SESSION_*`, `CLAUDE_CODE_ENTRYPOINT`…), aby se CLI nepovažovalo za vnořené. Žádné přepínače obcházející potvrzení/sandbox se nepřidávají.
4. **Stav procesu:** sladění s tmux čte `#{pane_dead}`, `#{pane_dead_status}`, `#{pane_dead_signal}`; `TerminalSessionInfo` nese `processExited`, `processExitCode`, `processExitSignal` a `profileId`. Změna se rozešle přes `/ws/events` (`session`) a agent manager z přechodu běží → skončil zapíše událost do Výstupu (nenulový kód / signál = varování). Žádné stavy odvozené z výstupu CLI.
5. **Přerušení** = `tmux send-keys` kláves z profilu (validované `Escape|Enter|Tab|C-x|F1–F12`); u skončeného procesu `409 PROCESS_EXITED`. **Znovu spustit** = `respawn-pane -k` se stejným příkazem, jen když proces skončil (`409 PROCESS_RUNNING`). Pauza (SIGSTOP) se neimplementuje.

## Docker

1. **Přehled:** `docker version --format '{{json .}}'` (verze, platforma, kontext; chyba → stav podle stderr: CLI nenalezeno nebo hláška Docker Desktopu o chybějící WSL integraci = `missing`, `permission denied` = `permission`, `Cannot connect`/`Is the docker daemon running` = `down`, timeout/jiné = `error` s redigovaným koncem stderr), pak `docker ps --no-trunc --format '{{json .}}'` – řádek po řádku, porty z textu `Ports` (IPv4/IPv6 sloučené, rozsahy rozbalené max. na 32, publikované první), compose projekt/služba ze štítků. Výsledek se 1 s cachuje a souběžné dotazy se slučují (`?refresh=1` cache obejde).
2. **Detail:** `docker inspect --type container -- <ref>`; `ref` musí odpovídat `^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$` (nikdy nezačíná `-`). Z `Config.Env` se posílají jen názvy, příkaz (`Entrypoint` + `Cmd`) prochází `redact()`, nulové časy (`0001-01-01…`) → `null`. U Docker Desktopu má `Mounts[].Source` tvar `/run/desktop/mnt/host/wsl/…`; skutečnou cestu ve WSL dávají štítky `desktop.docker.io/binds/N/Source|Target`. Dev Container se pozná podle štítků `devcontainer.config_file` / `devcontainer.local_folder`. „No such container“ → `404 CONTAINER_NOT_FOUND`, jinak `503 DOCKER_UNAVAILABLE`.
3. **Zastavení:** jen s `{confirm: true}` (zod `z.literal(true)`), `docker stop --time 10 -- <ref>`; zápis do logu backendu, zneplatnění cache. Žádné jiné mutace (start, rm, exec) API nenabízí.
4. **Klient** (`features/docker/docker-store.tsx`): polling 5 s jen když je panel otevřený a dokument viditelný (`computed` nad layoutem + `visibilitychange`), detail se obnovuje se seznamem; zmizelý kontejner (404) se v detailu označí, ne jako chyba.

## Hledání v obsahu

`GET /api/projects/:id/search/content?q=&regex=&case=&word=&include=&exclude=` spustí `rg --json --no-config --hidden --sort=path --max-count 50 --max-filesize 2M [--fixed-strings] [--ignore-case|--case-sensitive] [--word-regexp] [--glob …] --regexp <q> -- .` v kořeni projektu (bez shellu). Pořadí globů: zahrnout → vyloučit → `files.hide`/`files.exclude` z konfigurace (poslední vyhrává, takže vyloučené složky nejdou zahrnout). Výstup se čte po řádcích; bajtové offsety shod se převedou na UTF-16 indexy, dlouhé řádky se zkrátí na 240 znaků kolem první shody (`cutStart/cutEnd`), `col/length` míří do celého řádku pro výběr v editoru. Při 1 000 shodách nebo 64 MB výstupu se rg ukončí (`truncated`), po 10 s také (`timedOut`). Zavření spojení klientem (nový dotaz – `AbortController`) rg ukončí. Kód 2 bez výsledků a s chybou regexu/globu → `400 INVALID_QUERY` s textem rg.

## Nahrazování v projektu

Klient má poslední výsledek hledání včetně dotazu, se kterým vznikl (`contentResult.query`), a pro každý řádek skutečný počet shod (`count`, náhled jich u dlouhých řádků může ukázat méně). `POST /api/projects/:id/search/replace {q, regex, case, word, replacement, files: [{path, expected, capped}], confirm: true}`: dotaz se převede na JS RegExp (`buildMatcher` v `@wsls/shared` – escapovaný text, `(?<!\p{L}…)(?:…)(?!…)` pro celá slova, flagy `gu` + `i`), soubor se načte přes `FileService`, nahradí po řádcích (jako rg bez `--multiline`; `$1`/`$<jméno>`/`$&`/`$$` jen v regex režimu; prázdná shoda → přeskočit) a zapíše s revizí z načtení (`writeFile` – atomicky, BOM a práva zachová). Počet náhrad se musí rovnat počtu shod z rg (u souboru na limitu 50 řádků / 1 000 shod alespoň tolik) – jinak se soubor přeskočí (změnil se, nebo se dialekty regexu liší). Shrnutí a přeskočené soubory jdou do Výstupu (zdroj `replace`). Stejná funkce počítá i náhled v klientu (`previewReplacements`).

## Typy pro Monaco

`GET /api/projects/:id/typings` → `ProjectTypings`. Klient (`typings-store.ts`) je načte po otevření prvního TS/JS souboru projektu a drží je v paměti per projekt; v Monacu (`applyTypings`) jsou vždy jen typy aktivního projektu: `setExtraLibs` s cestami `file:///wsls/<projectId>/node_modules/<balíček>/…` (modely souborů mají `file:///wsls/<projectId>/<cesta>`, takže běžná resoluce `node_modules` směrem nahoru funguje), `setCompilerOptions` z tsconfigu (mapování názvů na enumy, `lib` → `lib.<x>.d.ts`, `paths` s `baseUrl` ve virtuálních cestách; `module` ESNext a `moduleResolution` vždy `bundler`). TS worker Monaca bere extra libs jako kořenové soubory a `fileExists/readFile` čte i z nich, proto se posílá i zkrácený `package.json` balíčku (`types`, `exports`, `typesVersions`). Soubory projektu zná worker jen jako otevřené modely.

## Problémy: tsc

Kontrola se spouští jen tlačítkem. `TscService` najde TypeScript přes `createRequire(<root>).resolve('typescript/package.json')` (i vytažený do nadřazeného `node_modules`), tsconfigy `tsconfig*.json` v kořeni a výchozí volbu (u „solution“ tsconfigu jeho reference, JSONC se parsuje vlastním odstraněním komentářů a koncových čárek). Výchozí režim je `build`, má-li `tsconfig.json` `references`: `node -e <skript>` s `WSLS_TS_DIR`/`WSLS_TS_CONFIG` načte TypeScript projektu a spustí `createSolutionBuilder` nad hostitelem, jehož `writeFile/readFile/fileExists/getModifiedTime/deleteFile` pracují s mapou v paměti (`.js` jako prázdné, `.d.ts`/`.tsbuildinfo` s obsahem) – reference se sestaví v pořadí závislostí a nic se nezapíše na disk (`tsc -b --noEmit` končí TS6310 a `.tsbuildinfo` zapisuje). Diagnostiky se formátují `ts.formatDiagnostic` do stejného tvaru jako `--pretty false`. Jinak (nebo na výběr) pro každý tsconfig: `node <typescript>/bin/tsc --noEmit --pretty false -p <cfg> --incremental --tsBuildInfoFile <dočasný adresář>/<i>.tsbuildinfo` (composite projekt by jinak zapsal `.tsbuildinfo` do projektu) s cwd = kořen, sanitizovaným prostředím, `detached` (zrušení/timeout 5 min ukončí celou skupinu). Kódy 0/1/2 = výsledek, jinak `failed` s koncem výstupu. Diagnostiky (`soubor(ř,s): error TSxxxx: …` + odsazené pokračování; globální `error TSxxxx`) se deduplikují, cesty mimo projekt nejsou klikací, max. 5 000. Stav jde klientům událostí `tsc` (projektová) a shrnutí do Výstupu (zdroj `tsc`). Klient označí výsledek jako zastaralý po `fs` změně zdrojového souboru.

## Výstup a log backendu

- Projektové události (`OutputLog`, 300 na projekt, zdroje `run`, `git`, `agent`, `tsc`, `replace`) → událost `output`.
- Log backendu (`log.ts`, ring 2 000 záznamů s `seq`) → `GET /api/system/logs` a událost `backend-log` všem oknům (kromě `debug`; ochrana proti zacyklení).
- `redact()` se aplikuje na každý záznam logu i Výstupu a na výstup gitu v chybách API: tokeny v query a URL, `user:pass@` v URL, `Authorization`/`PRIVATE-TOKEN`/`X-…-Token`, známé formáty tokenů a hodnoty tajných proměnných prostředí backendu (název obsahuje TOKEN/SECRET/PASSWORD/PSW/API_KEY/…, délka ≥ 8, ne cesta).

## Terminálový tok

1. `POST /api/projects/:id/terminals` → `tmux new-session -d -s wsls_<id> -c <root> -x -y -e TERM_PROGRAM=wsl-studio -- <shell> -l ; set-option -t =wsls_<id>: @wsls_id … ; …`.
   Metadata (`@wsls_id`, `@wsls_project`, `@wsls_kind`, u agentů `@wsls_profile`) jsou uložená přímo v tmux, takže relace jdou obnovit i bez `sessions.json`.
2. Klient si vyžádá `POST /api/ws-ticket {target: "terminal:<id>"}` a otevře `WS /ws/terminal/<id>?ticket=…&cols=…&rows=…`.
3. Server spustí přes node-pty `tmux attach-session`. První okno dostane roli `writer`, další okna `observer` (`-f read-only,ignore-size`).
4. Výstup PTY se sdružuje (5 ms / 32 KB) a posílá jako **binární rámce**. Klient po zpracování v xterm (callback `write`) posílá `{type:"ack", bytes}`. Server nad 2 MB nepotvrzených dat volá `pty.pause()`, pod 512 KB `resume()`, a nad 8 MB ve frontě WebSocketu klienta odpojí s kódem `4408`.
5. Odpojení = `SIGHUP` tmux klientovi, relace zůstává. Ukončení = `tmux kill-session`.
   Vstup přijatý dřív, než tmux klient vypíše první výstup (do té doby je jeho PTY v cooked režimu a Ctrl+C by poslalo SIGINT jemu samotnému), se drží ve frontě (max. 64 Ki znaků) a pošle se po prvním výstupu.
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
- `client/src/features/git/git-store.tsx`: status per projekt, plánování obnovy, dekorace Exploreru (`gitDecorations`), počet změn, rozepsaná zpráva commitu, porovnání (pseudo-záložka per projekt), operace s potvrzeními a dialogem pro přihlášení v terminálu.
- `client/src/features/git/GitView.tsx`: panel Git (postranní i spodní záložka `wide`), výběr větve, sekce Konflikty / Připravené / Změny / Nesledované.
- `client/src/features/git/GitDialogs.tsx`: dialogy Stash (uložit, seznam s Apply/Pop/Smazat s potvrzením v řádku) a Srovnat s remote (náhled, volby záloha/koš, Fetch a obnovit); host v `App` pod `DialogHost`, otevírá se signálem `gitDialog`. Modály se vrství – Escape zavře jen nejvyšší (`modalStack` v `Dialog.tsx`).
- `client/src/features/git/GitDiffPane.tsx`: záložka a Monaco DiffEditor (jen ke čtení) s akcemi stage/unstage/otevřít.
- `client/src/features/search/content-search-store.ts`, `ContentSearch.tsx`: režim hledání (`searchMode`), dotaz a výsledky v modulových signálech (přežijí přepnutí panelu), zrušení předchozího požadavku, výsledky po souborech s náhledem a skokem s výběrem shody (`revealRequest.length`).
- `client/src/features/problems/tsc-store.ts`, `ProblemsPanel.tsx`: stav tsc per projekt (událost `tsc`), výběr režimu (`tsc -b` / `tsc -p` + tsconfig), zastaralost podle `fs` událostí, sekce TypeScript a Otevřené soubory se stavem typů z node_modules; počet u záložky = Monaco + tsc.
- `client/src/features/editor/typings-store.ts`, `monaco.ts` (`applyTypings`, `mapCompilerOptions`): typy z node_modules a volby tsconfigu pro TS worker Monaca.
- `ContentSearch.tsx` + `content-search-store.ts` (nahrazování): pole *Nahradit za*, náhled náhrad, *Vynechat* / *Nahradit v souboru* / *Nahradit vše*, potvrzení, přeskočení souborů s neuloženými změnami, nové hledání po zápisu. Ctrl+Shift+H.
- `client/src/features/output/output-store.ts`, `OutputPanel.tsx`: Projekt / Backend, filtr zdroje a úrovně, kopírování.
- `client/src/features/agents/agents-store.ts`: profily a dostupnost, relace agentů (podmnožina relací `kind: agent`), akce (start, otevřít/odpojit terminál, přerušit, znovu spustit), nedávné změny souborů z `fs` událostí (max. 40 na projekt, bez atribuce).
- `client/src/features/docker/docker-store.tsx`, `DockerView.tsx`, `DockerIcon.tsx`: panel Docker (stav démona, seznam po compose projektech s odkazy na porty, detail ve stejném panelu, zastavení přes `confirmDialog` s upozorněním na `--rm`, Dev Container a compose).
- `client/src/features/agents/AgentsView.tsx`: panel AI agenti (relace v projektu s upozorněním na sdílený pracovní strom, profily, změny v projektu), dialog Nový agent. Terminál agenta je běžná záložka spodního panelu; stav „proces skončil (kód N)“ ukazuje i seznam terminálů.

## Testy

- `tests/unit`: cesty, origin policy, auth (bootstrap, rate limit, tickety, oprávnění souborů), sanitizace env, projekty (traversal, symlink únik).
- `tests/integration`: reálný HTTP server a tmux na odděleném socketu. Pokrývá HTTP/WS autorizaci, interaktivní bash, Unicode/ANSI, resize, Ctrl+C, detach/reattach, observer/takeover, nezávislé relace, restart backendu, terminate, `exit`, neplatné zprávy a velký výstup.
- `tests/unit`: navíc `file-service` (revize, EOL/BOM, binární detekce, atomický zápis, symlinky, `.git`) a `search` (fuzzy, ignorovací pravidla).
- `tests/integration/files.test.ts`: souborové API, 409 konflikt, traversal, CRUD s potvrzením, hlavičky `raw`, hledání bez `node_modules`, meta projektu, cwd terminálu, watcher přes WS (`subscribed`, `seq` bez děr, `fs-resync` nad 500 změn, odhlášení).
- `tests/unit/runs.test.ts`: parsování `/proc`, strom procesů (signál jen potomkům, recyklované PID), detekce URL, příkaz úlohy, skripty a správce balíčků, `X-Frame-Options`/`frame-ancestors`, schémata konfigurace a bridge.
- `tests/integration/runs.test.ts`: reálný tmux a Node server ve fixture projektu: start → ready, detekce URL, log, `preview-check`, Stop s eskalací SIGTERM/SIGKILL jen na strom (vnuci, procesy mimo strom přežijí), `failed` s kódem, obsazený port, port IDE, `X-Frame-Options: DENY`, restart backendu, ukončení relace úlohy.
- `tests/unit/git.test.ts`: parser porcelain v2 (přejmenování, konflikty, submodul, mezery, čeština), rozpoznání chyb gitu, prostředí gitu, schémata větve, zprávy a `prefill`.
- `tests/integration/git.test.ts`: reálný git v dočasných repozitářích s izolovanou globální konfigurací: status a diff všech režimů s názvy `a b.ts`, `-dash.ts`, `čeština.ts`, `x*.ts`; stage/unstage (doslovné cesty, smazání, přejmenování, repo bez commitu); odmítnutí cest mimo projekt a `.git`; commit (prázdná zpráva, `#` řádky, nic k commitu); větve (neplatné názvy, změny, které by se přepsaly); push/fetch/pull s lokálním bare remote včetně `-u`, rozejitých větví a bez force; HTTP remote s 401 → `GIT_AUTH_REQUIRED`; projekt jako podadresář repa; merge konflikt; `git-changed` po `git add` zvenku; terminál s `prefill` (vepíše, nespustí).
- `tests/integration/agents.test.ts`: falešné CLI agenta (TUI v raw režimu, `--version`, Esc → „INTERRUPTED“, `q` → kód 3) a profily dostupný / chybějící / rozbitý: detekce v login shellu, start v kořeni projektu s argumenty z profilu, odfiltrované proměnné rodičovské relace Claude Code, `@wsls_profile`, pořadové názvy, přerušení, odpojení klienta bez ukončení, konec s kódem ve stavu i Výstupu, znovu spustit, restart backendu (i bez `sessions.json`), `NOT_AN_AGENT`, ukončení s potvrzením.
- `tests/unit/stage6.test.ts`: náhledy shod (UTF-8 → UTF-16, emoji, dlouhé řádky), sběr `rg --json` s limitem, argumenty rg (dotaz s pomlčkou, pořadí globů), schéma dotazu, parser tsc, JSONC, cesty tsconfigu, redakce tajemství.
- `tests/integration/stage6.test.ts`: hledání v obsahu přes API (Unicode, mezery v cestách, `.gitignore`, `node_modules`, velké a binární soubory, velikost písmen, celá slova, regex, globy, chybný regex → 400, limit 1 000 / 50), tsc se skutečným TypeScriptem (solution tsconfig, chyba s cestou a řádkem, souběh → 409, oprava, jednotlivý tsconfig, neplatné cesty, zrušení, projekt bez TS), log backendu přes API i událost, Ctrl+C hned po připojení terminálu.
- Po v1: `tests/unit/replace.test.ts` (sestavení regexu z dotazu, celá slova s diakritikou, skupiny a `$` v náhradě, CRLF, prázdná shoda, náhled, schéma), `tests/integration/replace.test.ts` (nahrazení přes API z výsledku rg: BOM/CRLF/práva, dlouhý řádek, regex se skupinami, soubor změněný od hledání se přeskočí, neplatné požadavky), `tests/integration/typings.test.ts` (sběr typů: types/exports/`@types` fallback, relativní a holé importy, `/// <reference>`, workspace `.ts`, symlink mimo kořeny, volby přes TypeScript i bez něj), `tests/integration/git-destructive.test.ts` (zahodit změny s košem, stash včetně podadresáře `sub [*]`, reset na upstream se zálohou, ověření stavu, chybějící upstream), v `tests/integration/stage6.test.ts` build režim tsc (solution, composite s TS6305 v `-p`, chyba v upstream projektu, nic se nezapíše). E2E: `git-destructive.spec.ts` (zahodit změny + koš, stash uložit/pop/smazat, srovnat s remote s náhledem a zálohou), `replace.spec.ts` (Ctrl+H v Monacu, nahrazení v projektu s náhledem, vynecháním a přeskočením neuloženého souboru; Problémy v režimu `tsc -b`), `typings.spec.ts` (chyba typu z `node_modules`, `paths` alias, hover s typem z deklarace).
- Docker: `tests/helpers/fake-docker.ts` (falešné `docker` CLI ve stylu skutečného – stav v `state.json`, režimy ok/down/permission, `ps`/`inspect`/`stop`, log volání), `tests/integration/docker.test.ts` (parsování portů a štítků, klasifikace chyb, mapování inspect bez hodnot env a s cestami Docker Desktopu; API: přehled, detail, stop jen s potvrzením a jen s platným ID, 404 po zastavení, démon neběží, bez práv, CLI chybí), `tests/e2e/docker.spec.ts` (ikona pod AI agenty, seznam se skupinami a porty, detail bez hodnot env, zrušení i potvrzení zastavení, obnovení po výpadku démona). Testy nikdy nevolají skutečný Docker.
- `tests/stress/stress.test.ts` (`npm run test:stress`, mimo `npm test`): produkční backend jako samostatný proces, měří RSS z `/proc`: 500 MB výstupu terminálu s ACK klientem, pomalý klient bez ACK (pozastavení po 2 MB), 10 000 souborů najednou (`fs-resync` místo jednotlivých událostí), Git status a hledání nad nimi, smazání, 4 vlny vytvoření/smazání (ustálení paměti).
- `tests/e2e`: produkční build v headless Chromiu. `studio.spec.ts` pokrývá přihlášení, přidání projektu, terminál, reload, restart backendu, dva terminály, layout a útok z jiného localhost originu. `files.spec.ts` pokrývá Explorer, editaci a Ctrl+S, obnovu záložek, externí změnu, konflikt s diffem a přepsáním, CRUD v Exploreru, obrázek, Ctrl+P, Problémy a CSP s Monaco workery. `run.spec.ts` pokrývá spuštění Vite projektu z UI, „Použít pro náhled“, náhled, bridge, pokusy iframe o přístup k DOM, API a WS IDE, HMR po Ctrl+S v Monacu a Stop s uvolněním portu. `git.spec.ts` pokrývá dekorace Exploreru a počet v railu po externích změnách, DiffEditor, stage/unstage zaškrtnutím, commit Ctrl+Enter, novou větev, push s nastavením upstreamu, dialog „Vyžaduje přihlášení“ → terminál s předvyplněným `git fetch` a obnovu stavu po uložení v Monacu. `agents.spec.ts` pokrývá panel AI agenti s falešným CLI: profily a dostupnost, nový agent přes dialog, terminál agenta, přerušení (Esc dorazí do CLI), dva agenti a upozornění na sdílený strom, změny souborů bez atribuce, konec CLI s kódem, znovu spustit, ukončení s potvrzením a události ve Výstupu. `stage6.spec.ts` pokrývá hledání v obsahu (Ctrl+Shift+F, volby, chyba regexu, globy, skok s výběrem), Problémy z tsc (skok, zastaralý výsledek, oprava), Výstup (filtr zdroje, Backend) a přepínání dvou projektů (terminály, záložky, Git, Problémy, Výstup, hledání). `three.spec.ts` spustí `examples/three-terrain` (pokud má nainstalované závislosti) a ověří skutečné statistiky z `renderer.info` a ovládání kamery.
