# A single launcher for AgentFactory

**Date:** 2026-12-20
**Status:** Draft for review. Design only: nothing here is built. The owner confirmed on 2026-12-20: one owning process, built on the `af` CLI (reading B in section 1), and six answers to the questions in section 7, each as this document recommended it (listed in section 1 and under "Settled" in section 7). Two questions are still open. Everything else is proposed.
**Checked against:** `origin/main` at `437ad84`, by reading the code. Nothing was run. Section 9 lists what could not be checked.

Sections 1 and 3 to 7 are the proposal. Section 2 is the evidence behind it.

## 1. The reading, settled, and what is proposed for it

**The reading.** "A single launcher" can mean four things, and they are four different designs:

| | Reading | What it is |
|---|---|---|
| A | One command | One documented way to start everything on a machine. The parts stay separate processes, and nothing owns them once they run. |
| B | One owning process | One long-running parent per machine. It starts the parts, restarts them, checks which build they run, and is the only thing the operating system starts. |
| C | One process | The board and the supervisors run inside one Node process. |
| D | One installed app | AgentFactory is installed as a package or a desktop app instead of run from a checkout. |

Which one is meant was the first open question of this document. **The owner confirmed on 2026-12-20: one owning process, built on `af`.** That is reading B, built by growing the `af` CLI that exists. It gives A on the way. C and D are not pursued, and section 5 keeps the reasons.

**The owner also confirmed six answers on 2026-12-20**, each as this document recommended it. They answer six of the eight questions that section 7 listed then:

- **A different build.** A part on another build than the launcher that started it exits. A worker's MCP server on another build than its dispatcher exits before it opens the database, and the task waits without spending an attempt. A supervisor on another machine than the board keeps today's warning, until `af upgrade` has run on two machines a few times.
- **Acting by itself.** The launcher does not restart when it sees a new build on disk and does not pull on a schedule.
- **Drain.** A drain waits 20 minutes for sessions in flight, with a flag to skip the wait.
- **Windows.** The start is at logon, in the user's session.
- **Entry points.** The `*:dev` scripts and `npm run <supervisor>` stay for development. `start-board.ps1` and `npm run supervisors` go once `af` covers them.
- **Dev mode.** The build check applies to `dist` mode, and a part in dev mode reports "dev" as its build.

Nothing else is decided. What the launcher does beyond these answers, the two open questions in section 7 and the tasks in section 8 are proposals.

**The proposal.**

- `af` is already most of reading A: `af up` and `af start` start the board and the enabled supervisors from one file. Three things keep it from being the single launcher. Other entry points go around it and read their settings differently. It starts processes and then lets go of them. It does not look at which build it starts.
- Make `af up` the one owning process on each machine: one machine file, restart of a part that dies, a build check at every start, and `af upgrade` for pull, build and restart in one step. The operating system starts only `af up`.
- Keep the build stamp from #147 as the source of the version. The launcher checks it. It does not hand a version in.
- No launcher reaches an agent host's MCP session or an open browser tab. Each needs its own small fix (tasks 10 and 11). One hazard found on the way needs one too: commands that only read can migrate the database (task 1). These three do not depend on the launcher.

## 2. Today

### 2.1 Every way a part gets started

| # | Entry point | Starts | Reads | Restarted by |
|---|---|---|---|---|
| 1 | `npm start` (`af up`) | The board, then the enabled supervisors, as foreground children from `dist/`. With `--dev`: through `tsx`, plus Vite | `.env`, the shell, `agentfactory.json`, flags. Children get that environment plus `AGENTFACTORY_DB`, `PORT`, `AUTH_MODE` (`cli/src/runtime.ts`) | Nobody. An exited child is logged and left out (`cli/src/commands/lifecycle.ts:263`) |
| 2 | `npm run af -- start` | The same, detached. PIDs in `.agentfactory/state.json` | As 1 | Nobody. `af` exits once they run |
| 3 | `npm run web`, `web:dev:server` | The board alone | The shell only: `AGENTFACTORY_DB` (relative to the working directory), `PORT`, `AUTH_MODE`, `AF_*` (`web/server/index.ts`) | Nobody |
| 4 | `start-board.ps1` (Windows) | The board alone, from `dist/` | Its parameters. It forces `AUTH_MODE=token` and ignores an inherited `AGENTFACTORY_DB` | Nobody |
| 5 | `npm run dispatcher` (also `reviewer`, `watcher`, `intake`) | One supervisor | Its config file: `db`, relative to that file, or `board` with a token from the shell. No `.env` | Nobody |
| 6 | `npm run supervisors` | The four supervisors under `concurrently`. Not the board | As 5, with the default file names in the repo root | Nobody |
| 7 | systemd user units (Linux) | Not in the repository, on any branch | Not checked | The unit, if it says so |
| 8 | A dispatcher, per task | One agent CLI session. That session starts the MCP server from `packages/mcp/dist/` as it is on disk at that moment (`dispatcher/src/index.ts:73`) | Environment the dispatcher writes: backend, workspace, task, stage, host (`dispatcher/src/dispatcher.ts:884`) | Not restarted. The task is retried |
| 9 | A reviewer, per review | One agent CLI session, without the board's MCP server | The prompt on stdin | Not restarted. The review is retried |
| 10 | An agent host, for interactive work | The MCP server in the tracked `.mcp.json`: `npx tsx packages/mcp/src/index.ts`, the source and not `dist/` | `.mcp.json`: one machine's database path and a workspace pin | The agent host, on reconnect |
| 11 | `npm run token`, `af init`, `af doctor`, `af status` | A short process that opens the database itself | `AGENTFACTORY_DB` or the manifest | Does not apply |
| 12 | A browser tab | The client bundle the board serves when the page loads | Does not apply | A reload by the person |

A Windows machine has 1 to 6 and 8 to 12 on offer. A machine that runs supervisors only uses 5, or `af up` with the board disabled in the manifest, with `board` in each config.

### 2.2 Where a machine's configuration lives

| File | Tracked | Holds |
|---|---|---|
| `agentfactory.json` | No | Database path, port, auth mode, which supervisors run. Read by `af` only |
| `.env` | No | Port, auth mode, database path, tokens. Loaded by `af` only (`cli/src/env.ts`) |
| `dispatcher.config.json`, `reviewer.config.json`, `intake.config.json` | No | Each its own `db` or `board`, plus tuning |
| `watcher.config.json` | **Yes** | The same for the watcher. A machine that edits it builds as `-dirty`. Pull request #149, open and not merged on 2026-12-20, stops tracking it |
| `.mcp.json` | **Yes** | The interactive MCP server's command and one machine's database path |
| `intake.env`, `start-intake.ps1`, `start-watcher.ps1` | No | Named in `.gitignore`: start scripts and environment files that exist on a machine and nowhere else |
| The board's own settings | In the database | Engines, models, prices, intake and workspace settings. Already in one place |

### 2.3 What goes wrong between them

Each row is read from the code. None was reproduced.

| # | Problem | Evidence |
|---|---|---|
| 1 | **A rebuild changes what starts next, not what runs.** A process keeps the build it loaded, and nothing restarts it | Core reads the stamp once (`core/src/buildVersion.ts:206`). `af` only prints a note when `dist/` is older than the source (`prepareBuildIfNeeded`) |
| 2 | **`af restart --build` is the one tool for it, and it is thin.** It reaches only what `af` tracks. It stops the parts before it builds, so the board is down for the build. A failed build leaves everything stopped | `runRestart` calls `runStop`, then `runStart`, which builds first and throws when the build fails (`cli/src/commands/lifecycle.ts:560`) |
| 3 | **A dispatcher on the old build starts MCP servers from the new one.** It resolves the MCP entry on disk for every session, so one task runs on two builds | `dispatcher/src/index.ts:70`. The comment there calls it intended |
| 4 | **Any process that opens the database migrates it.** After a rebuild that adds a migration, the first worker's MCP server in db mode (problem 3) moves the schema under a board and supervisors on the old build. `af status`, `af doctor` and `npm run token` do the same | `openCore` always runs the migrations (`core/src/index.ts:385`). Callers: `mcp/src/index.ts:52`, `cli/src/commands/lifecycle.ts:624`, `cli/src/commands/doctor.ts:370`, `web/server/mintToken.ts` |
| 5 | **The database path is named in up to seven places:** the manifest, `AGENTFACTORY_DB` (which wins over the manifest), four supervisor configs and `.mcp.json`. Supervisors ignore `AGENTFACTORY_DB`, so `af up --db other.db` moves the board and leaves the supervisors on the file their configs name. `--port` does the same to a local supervisor in board mode | `cli/src/manifest.ts:143`. Each supervisor's `index.ts` resolves `config.db`. `af doctor` warns, and does not fail, on a difference (`cli/src/commands/doctor.ts:91`) |
| 6 | **`.env` reaches a part only through `af`.** A git host token or a board token kept there is missing under entry points 3 to 6 | `cli/src/env.ts` is the only loader |
| 7 | **Sign-in depends on the entry point.** `start-board.ps1` forces token sign-in. `af` and `npm run web` default to none | `start-board.ps1`, `web/server/index.ts:11`, `cli/src/manifest.ts` |
| 8 | **Nothing brings back a part that died.** A supervisor exits on purpose on any unhandled error, and a board-mode supervisor exits when the board does not answer at its start | `installCrashGuard` (`core/src/supervisorRuntime.ts:83`). The `supervisor_down` alert and the red dot in the Live view tell a person |
| 9 | **`af` knows a process by its PID alone.** After a reboot a PID in the state file can belong to another program. `af start` would call it "already running", and `af stop` would end it | `isPidAlive` is `process.kill(pid, 0)` (`cli/src/state.ts:68`) |
| 10 | **A part in dev mode is two builds:** its own source through `tsx`, and core from the last build. The interactive MCP server runs this way while a dispatched worker gets `dist/`. `npm run af` runs the CLI this way too | `core/package.json` exports point at `dist/`. Root `package.json`, script `af` |
| 11 | **`af status` sees one machine.** It probes `127.0.0.1` and reads heartbeats from the local database file. On a supervisor-only machine it shows neither the board's build nor a heartbeat | `runStatus` (`cli/src/commands/lifecycle.ts:612`) |

### 2.4 The claims in #147, checked

| Claim | Result |
|---|---|
| There is no single launcher: units, `af start`, `npm run dispatcher` and a worker's MCP server each start processes | True, and the list is longer: table 2.1 |
| Processes run a `dist/` that can be older than the checkout | True |
| Nothing is refused by version | True. Only a missing capability name refuses (status 426 at `whoami`, `web/server/routes/agentOps.ts:111`). Another build is a warning in the log and a mark in the Live view |
| The handshake runs once, when a board-mode supervisor starts. A db-mode supervisor and an MCP session never do it | True. The MCP entry has no handshake at all |
| A long-running supervisor or MCP session can stay on an old build | True. The reverse also happens and is not in #147: problem 3 |
| An MCP session reports its build only to its agent host | True (`mcp/src/server.ts:50`). The board stores nothing about it |
| A browser tab keeps its old client bundle, and the page foot shows the server's build | True. The bundle carries no build of its own (`web/vite.config.ts`), the foot polls `GET /api/build`, and nothing asks for a reload. One thing more: the client build empties its output folder and the bundle has one lazily loaded part, so an old tab that asks for that part after a rebuild can be answered with `index.html` (`web/server/static.ts:24`) |
| `watcher.config.json` is the one machine config that is tracked | True for the supervisor configs. `.mcp.json` is tracked too and holds one machine's database path, so a machine that changes it also builds as `-dirty` |
| Until a tag exists every build is "unversioned" | True, and none exists: `git ls-remote --tags origin` is empty. Two unversioned builds compare as equal, so the mark for another build cannot appear today |

## 3. The options

| Option | What it is | Replaces | Keeps | Costs |
|---|---|---|---|---|
| **0. Do nothing** | `af`, the scripts and the units stay. #147's marks say when builds differ | Nothing | Everything | Nothing now. Every row of 2.3 stays. An upgrade stays "pull, build, restart each part by hand, on each machine" |
| **A. One command** | `af` becomes the only documented entry. Units and scripts call it | `start-board.ps1`, `npm run supervisors`, units that call `node` directly | Separate processes. `af start` still detaches and leaves | Small: scripts and docs. A part that dies stays down. On Linux each part is still its own unit |
| **B. One owning process** | `af up` stays running as the parent of the parts: it starts, restarts, checks the build, drains and upgrades. The operating system starts only it | The detached orphans of `af start`, one unit per part, restarts by hand | One process per part, the supervisor config files, db and board mode, the build stamp | Medium: a small process supervisor to own and test on Windows and Linux. One more process. The launcher must also replace itself in an upgrade |
| **C. One process** | One Node process hosts the board and the four supervisors | Five processes on the board machine | Separate supervisor processes on every other machine, so both shapes have to be kept | High. Each entry file wires itself at the top of the module and must be taken apart. One unhandled error in a supervisor takes the board down, because the crash guard exits the process. The blocking calls (`taskkill` waits up to 10 s, `git remote get-url`, `where`) stall the board's requests and its event stream |
| **D. One installed app** | A published package, a single executable or a desktop app | Running from a checkout, and `git pull` with `npm run build` | The parts inside | Highest: a release pipeline, artifacts, updates, signing on Windows. It reverses #147, which chose the model of software that is deployed from a checkout and publishes nothing. Workers still need clones and signed-in agent CLIs, so the app does not make a machine self-contained |

## 4. What each option solves

| Need | 0 | A | B | C | D |
|---|---|---|---|---|---|
| Every part on a machine on one build | No. Shown, not enforced | Partly. Started together, free to drift | Yes. Checked at every start | Yes, on the board machine | Yes |
| Restart after a pull and rebuild | By hand, per part | One command. Sessions in flight are killed | One command: drain, build, restart | One restart. Sessions in flight are killed | An update step |
| Version handed in or checked at launch | Neither | Neither | Checked. A child on another build exits | Not needed inside the process | Handed in by the package |
| Machine configuration in one place | No | Partly. Four configs still name the backend | Yes. Named once, passed on | Yes | Yes |
| A part that dies comes back | No | No | Yes | Only as a whole, by the operating system | Depends on the app |
| A supervisor on another machine on the board's build | No. Marked | No. Marked | No. Marked | No. Marked | Partly. A version is easier to pin |
| An agent host's MCP session on the current build | No | No | No | No | No |
| An open browser tab on the current client | No | No | No | No | No |

The last two rows are the same in every column. Section 6 says what does reach them.

## 5. B, built on `af`: the choice and the proposal

The owner confirmed the choice of B, built on `af`, on 2026-12-20. The reasons below are the case that was made for it. The owner also confirmed six answers that day (section 7). Where one of them fixes a line below, the line says so. Everything else about what the launcher does, and what this write-up would not do, is proposed.

**Why B.**

1. The rows in 2.3 are problems of ownership: nothing restarts, nothing checks, nothing makes the settings agree. They are not problems of how many processes there are. B fixes ownership and leaves the process count. C changes the count and fixes ownership on the board machine only.
2. `af` holds most of the pieces: the manifest, `.env`, the start order, logs per part, a status view, a check for stale output. What is missing is what happens after start.
3. Every machine gets the same shape. The board machine and a supervisor-only machine run the same `af up` with a different machine file. Windows and Linux differ only in the small file that starts `af up`.
4. A parent can talk to its children. It can ask a dispatcher to finish its sessions before a restart. A unit file cannot.
5. Each task in section 8 is useful alone. The work can stop after any of them.

**What the launcher does (proposed, except where a line says confirmed).**

- Reads one machine file. The backend (the database file, or the board's address and a token) is named there once and passed to every part.
- Starts the board when this machine has one, waits for `/health`, then starts the supervisors, as today.
- Restarts a part that exits, with a growing wait. After repeated quick failures it stops trying and says so in `af status`.
- Checks the build. Before each start it compares the stamp on disk with the one it loaded, and tells each child which build to expect. A child that loaded another build exits with one line that names the fix. **Confirmed by the owner on 2026-12-20:** a part on another build than the launcher that started it exits. The check applies to `dist` mode, and a part in dev mode reports "dev" as its build. How the check is made, and what a part says as it exits, are proposed.
- `af upgrade`: pause claiming, fetch and fast-forward, build, then drain and restart every part, itself last. When the build fails it keeps the running parts, keeps claiming paused and says which step failed. **Confirmed by the owner on 2026-12-20:** a drain waits 20 minutes for sessions in flight, with a flag to skip the wait. `af upgrade` and its steps are proposed.
- `af install` writes the one unit or logon task that starts `af up`. **Confirmed by the owner on 2026-12-20:** on Windows the start is at logon, in the user's session. One unit on Linux is the recommendation in open question 1 and is not confirmed. `af install` is proposed.

**What this write-up would not do (proposed, except where a line says confirmed).**

- **Not C and not D**, for the costs in section 3. The owner's choice of B settles this one.
- **Not hand the version in at launch.** Git describes the checkout. A process runs `dist/`, which can be older. The stamp written by the build stays the truth, and the launcher checks it.
- **Not restart or pull by itself.** **Confirmed by the owner on 2026-12-20:** the launcher does not restart when it sees a new build on disk and does not pull on a schedule. The reason given: a build in the checkout must not end sessions in flight because a file changed. `af upgrade` as the one deliberate act is proposed.
- **Not refuse a supervisor on another machine by its version** as part of this work. Refusing needs both machines upgraded together. **Confirmed by the owner on 2026-12-20:** such a supervisor keeps today's warning, until `af upgrade` has run on two machines a few times. What follows after that is not decided.
- **Not move supervisor tuning into the machine file.** Models, engines and intake settings already live on the board. The config files keep what is left.
- **Not adopt a general process manager.** Windows and Linux would be supervised by different tools, and the build check and the drain would still have to be written. None was evaluated.

## 6. What no launcher reaches

| Out of reach | Why | What reaches it instead |
|---|---|---|
| An agent host's MCP session | The agent host starts it and is its parent. It lives until that session reconnects | The MCP server checks itself: on a tool call it compares the build it loaded with the stamp on disk (db mode) or the board's `buildVersion` (board mode) and says so in its answer. Task 10 |
| An open browser tab | It runs the bundle it loaded | The client checks itself: the bundle carries its build, the page compares it with `GET /api/build` on the poll it already makes, and shows a reload notice. Task 11 |
| A part on another machine | A launcher owns the processes of its own machine | That machine's launcher and its own `af upgrade`. The board already marks a supervisor on another build |
| A session already running | It cannot be moved to a new build | Drain: let it finish before the restart, up to a time limit. Task 6 |

## 7. Questions for the owner

### Settled on 2026-12-20

**Which reading is meant.** The owner confirmed one owning process, built on `af` (reading B, section 1). It was question 1 of the first draft.

**Six answers.** Eight questions remained after that. The owner was shown six of them, each with the answer this document recommended, and confirmed the recommended answer to each. The number in brackets is the one the question had among those eight.

- **May a different build refuse work, and where?** (Was question 1.) Three places, each with its own confirmed answer:
  - A part on another build than the launcher that started it exits.
  - A worker's MCP server on another build than its dispatcher exits before it opens the database, and the task waits without spending an attempt.
  - A supervisor on another machine than the board keeps today's warning, until `af upgrade` has run on two machines a few times. The other choices were hold (run, take no new work) and refuse. What follows after that is not decided.
- **May the launcher act by itself:** restart when it sees a new build on disk, or pull on a schedule? (Was question 3.) Confirmed: no. It does neither.
- **How long does a drain wait for sessions in flight** before it ends them? (Was question 4.) Confirmed: 20 minutes, with a flag to skip the wait.
- **Windows: start at logon in the user's session, or as a service before logon?** (Was question 6.) Confirmed: at logon, in the user's session. The reason given: the agent CLIs use that user's sign-ins.
- **Which entry points stay?** (Was question 7.) Confirmed: the `*:dev` scripts and `npm run <supervisor>` stay for development. `start-board.ps1` and `npm run supervisors` go once `af` covers them.
- **Is dev mode a way to run for real?** (Was question 8.) A part in dev mode is its source at start plus core's last build, so the build check cannot vouch for it. Confirmed: the check applies to `dist` mode, and a dev-mode part reports "dev" as its build.

Each answer fixes what it says and no more. How it is built is proposed (sections 5 and 8).

### Open

Two remain. They were questions 2 and 5 among the eight and are renumbered here.

1. **Linux: what do today's units start, and should one unit run the launcher, or should `af install` write one unit per part?** Recommended: one unit. Units per part give `systemctl` per part and lose the drain and the shared build check. The recommendation is not confirmed: what today's units start is still unknown (section 9).
2. **Should local supervisors go through the board** (board mode against `localhost`), so that only the board opens the database? It makes "only the board migrates" true by construction. The launcher would then have to mint and hold the service tokens. A yes changes task 2. This question has no recommendation.

## 8. Tasks, in build order

For reading B, the one the owner confirmed. The tasks themselves are proposed. Where a task rests on one of the six answers the owner confirmed on 2026-12-20 (section 7), its row says which part is confirmed, and the rest of that row is proposed like the others. Tasks 1, 10 and 11 do not depend on the launcher.

| # | Task | Done when |
|---|---|---|
| 1 | **Reading commands stop migrating** | `af status` and `af doctor` open the database without applying migrations and say when its schema is behind or ahead of the build. `npm run token` and `af init` still create a first database, and refuse to migrate an existing one while a board answers on the port |
| 2 | **One machine file** | `agentfactory.json` names the backend once (`db`, or `board` with a token variable) and the host name, and `af` passes them to every part. A supervisor config may leave the backend out. One that names another backend is refused at start, and `af doctor` fails on it. `--db` and `--port` move every part or none |
| 3 | **`af up` owns its children** | A part that exits is restarted with a growing wait, and after repeated quick failures is left down and reported. `af start` runs the same parent detached. The state file tells a process from a reused PID. `af status` shows the launcher and each part's restarts. `docs/architecture.md` draws the launcher |
| 4 | **Build check at launch** | The stamp carries an identity of the build beside the version, so two unversioned builds differ. The launcher runs from `dist/` like the parts it starts; a first start with no build still works. Before each start it compares the stamp on disk with its own and hands the expected build to the board and the supervisors, and each exits on a difference. It warns when the checkout is ahead of the build. **Confirmed by the owner on 2026-12-20:** a part on another build than the launcher that started it exits; the check applies to `dist` mode, and a part in dev mode reports "dev" as its build |
| 5 | **A worker's MCP server takes its dispatcher's build** | The dispatcher passes on the build it runs. An MCP server on another build exits before it opens the database. The dispatcher records a launch failure that names the restart and spends no attempt. **Confirmed by the owner on 2026-12-20:** a worker's MCP server on another build than its dispatcher exits before it opens the database, and the task waits without spending an attempt |
| 6 | **Drain** | On a message from the launcher a dispatcher and a reviewer stop claiming, finish their sessions and exit. `af stop` and `af restart` drain within a time limit. A flag keeps today's immediate stop. **Confirmed by the owner on 2026-12-20:** a drain waits 20 minutes for sessions in flight, with a flag to skip the wait |
| 7 | **`af upgrade`** | One command does: pause claiming, fetch, fast-forward, build, drain, restart every part and the launcher, report the build before and after. A failed build leaves the running parts running and claiming paused, and says so |
| 8 | **`af install` and `af uninstall`** | One systemd user unit on Linux, one logon task on Windows, each starting `af up` from this checkout. It prints what it wrote and never edits a unit it did not write. **Confirmed by the owner on 2026-12-20:** on Windows the start is at logon, in the user's session. One unit on Linux is the recommendation in open question 1 and is not confirmed |
| 9 | **One entry point in scripts and docs** | README, `CLAUDE.md` and the site name `af` as the way to start, stop and upgrade. `start-board.ps1` and `npm run supervisors` are gone. A note says how a machine with its own units moves over. **Confirmed by the owner on 2026-12-20:** those two entry points go once `af` covers them, and the `*:dev` scripts and `npm run <supervisor>` stay for development |
| 10 | **An MCP session says when it is behind** | On a tool call the MCP server compares its build with the one on disk or the board's and says so in its answer. Whether it also refuses a write is not decided: the owner's three answers on a different build (section 7) do not name an agent host's session |
| 11 | **A browser tab says when it is behind** | The client bundle carries its build. The page compares it with the board's and shows a reload notice. A request for a script that no longer exists is not answered with `index.html` |

## 9. Not checked

- **The systemd user units.** None is in the repository on any branch. Their commands, environment files and restart policy are unknown here. Everything in this document about Linux is what the code offers a unit, not what the units do.
- **Which entry point each machine uses today,** and whether the stack that does the daily work runs in dev mode.
- **Behaviour.** Nothing was run. Section 2 is read from the code at `437ad84`. That holds in particular for the reused PID, a failed build in `af restart --build`, the lazily loaded part of the client after a rebuild, and the migration by a worker's MCP server after a rebuild.
- **The change that stops tracking `watcher.config.json`.** It is pull request #149, open and not merged on 2026-12-20. This document describes the file as it is on `origin/main` and does not describe that change.
- **What a failed build leaves in `dist/`.** Tasks 4 and 7 rest on the answer.
- **macOS.** The CLI's README names it. This document covers Windows and Linux only.
- **Third-party process managers.** Not evaluated.
