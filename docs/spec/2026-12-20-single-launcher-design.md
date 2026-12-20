# A single launcher for AgentFactory

**Date:** 2026-12-20
**Status:** Draft for review. Design only: nothing here is built. The owner confirmed on 2026-12-20: one owning process, built on the `af` CLI (reading B in section 1), and six answers to the questions in section 7, each as this document recommended it (listed in section 1 and under "Settled" in section 7). Eight questions are open: the two from before, and six that the evidence review of this document raised on 2026-12-20. Everything else is proposed.
**Checked against:** `origin/main` at `85bb965`, by reading the code. The evidence review on pull request #148 ran sixteen statements on 2026-12-20, on Windows, in a throwaway clone with `85bb965` as the new build. Sections 2.3 and 2.4 say for each row whether it was run there or only read. Nothing was run for this document itself. Section 9 lists what could not be checked.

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

Nothing else is decided. What the launcher does beyond these answers, the eight open questions in section 7 and the tasks in section 8 are proposals.

**The proposal.**

- `af` is already most of reading A: `af up` and `af start` start the board and the enabled supervisors from one file. Three things keep it from being the single launcher. Other entry points go around it and read their settings differently. It starts processes and then lets go of them. It does not look at which build it starts.
- Make `af up` the one owning process on each machine: one machine file, one launcher per checkout that the other `af` commands can reach, restart of a part that dies, a build check at every start, and `af upgrade` for pull, build and restart in one step. The operating system starts only `af up`.
- Keep the build stamp from #147 as the source of the version. The launcher does not tell a part which version it is. It hands each part the expected build, and the part compares that with the stamp it loaded.
- No launcher reaches an agent host's MCP session or an open browser tab. Each needs its own small fix (tasks 4 and 5). Two hazards found on the way need one too: any process that opens the database can migrate it (task 2), and a dispatcher starts sessions from a build on disk that is not its own (task 3). These four do not depend on the launcher. Tasks 3, 4 and 5 need task 1, the identity of a build.

## 2. Today

### 2.1 Every way a part gets started

| # | Entry point | Starts | Reads | Restarted by |
|---|---|---|---|---|
| 1 | `npm start` (`af up`) | The board, then the enabled supervisors, as foreground children from `dist/`. With `--dev`: through `tsx`, plus Vite | `.env`, the shell, `agentfactory.json`, flags. Children get that environment plus `AGENTFACTORY_DB`, `PORT`, `AUTH_MODE` (`cli/src/runtime.ts`) | Nobody. An exited child is logged and left out (`cli/src/commands/lifecycle.ts:272`) |
| 2 | `npm run af -- start` | The same, detached. PIDs in `.agentfactory/state.json` | As 1 | Nobody. `af` exits once they run |
| 3 | `npm run web`, `web:dev:server` | The board alone | The shell only: `AGENTFACTORY_DB` (relative to the working directory), `PORT`, `AUTH_MODE`, `AF_*` (`web/server/index.ts`) | Nobody |
| 4 | `npm run web:dev` | The Vite dev client alone | Nothing of the machine's. It sends `/api` and `/events` to port 8787, whatever port the board is on (`web/vite.config.ts:9`) | Nobody |
| 5 | `start-board.ps1` (Windows) | The board alone, from `dist/` | Its parameters. It forces `AUTH_MODE=token` and ignores an inherited `AGENTFACTORY_DB` | Nobody |
| 6 | `npm run dispatcher` (also `reviewer`, `watcher`, `intake`, and the `*:dev` form of each) | One supervisor | Its config file: `db`, relative to that file, or `board` with a token from the shell. No `.env` | Nobody |
| 7 | `npm run supervisors`, `supervisors:dev` | The four supervisors under `concurrently`. Not the board | As 6, with the default file names in the repo root | Nobody |
| 8 | systemd user units (Linux), and the start scripts a machine keeps for itself (`start-intake.ps1`, `start-watcher.ps1`) | Not in the repository, on any branch. The scripts are only named in `.gitignore` | Not checked | The unit, if it says so |
| 9 | A dispatcher, per task | One agent CLI session. The dispatcher resolves the path of the MCP server in `packages/mcp/dist/` once, when it starts (`dispatcher/src/index.ts:73`), and each session loads that file as it is on disk then. An Antigravity session runs under core's runner, also from `dist/` on disk (`dispatcher/src/index.ts:76`) | Environment the dispatcher writes: backend, workspace, task, stage, host (`dispatcher/src/dispatcher.ts:884`) | Not restarted. The task is retried |
| 10 | A reviewer, per review | One agent CLI session, without the board's MCP server. Before an implementation review, one more session for the visualization. With consensus, several sessions. An Antigravity review runs under core's runner from `dist/` on disk (`reviewer/src/index.ts:116`) | The prompt on stdin | Not restarted. The review is retried |
| 11 | An agent host, for interactive work | The MCP server in the tracked `.mcp.json`: `npx tsx packages/mcp/src/index.ts`, the source and not `dist/`. Also `npm run mcp` (from `dist/`), `npm run mcp:dev` (the source), and an agent host's own MCP config outside the repository | `.mcp.json`: one machine's database path and a workspace pin | The agent host, on reconnect |
| 12 | `npm run token`, `af init`, `af doctor`, `af status` | A short process that opens the database itself. `af init` does so only when it mints a token | `af doctor` and `af status`: `.env` and the manifest. `npm run token`: the shell only, `AGENTFACTORY_DB` or else `./agentfactory.db` in the working directory | Does not apply |
| 13 | A browser tab | The client bundle the board serves when the page loads | Does not apply | A reload by the person |
| 14 | Any `af` command in a fresh clone | Nothing. With dependencies installed and no build, the CLI fails before it can build: it imports core's compiled output at the top (`cli/src/index.ts:3`) | Does not apply | Does not apply |

A Windows machine has every row on offer but the units in row 8. A machine that runs supervisors only uses 6, or `af up` with the board disabled in the manifest, with `board` in each config.

### 2.2 Where a machine's configuration lives

| File | Tracked | Holds |
|---|---|---|
| `agentfactory.json` | No | Database path, port, auth mode, which supervisors run. Read by `af` only |
| `.env` | No | Port, auth mode, database path, tokens. Loaded by `af` only (`cli/src/env.ts`) |
| `dispatcher.config.json`, `reviewer.config.json`, `watcher.config.json`, `intake.config.json` | No | Each its own `db` or `board`, plus tuning, plus this machine's clone paths (`repoPathOverrides`), repeated in each. The watcher's was tracked until #149, which is merged (`85bb965`). Since then a start with a selected supervisor's config missing is refused, and `af restart` checks that before it stops anything (`selectedConfigsPresent`, `cli/src/commands/lifecycle.ts:79`). A follow-up to #149 is under way and may change this handling again. This document describes `85bb965` |
| `.mcp.json` | **Yes** | The interactive MCP server's command and one machine's database path. The one machine config that is still tracked: a machine that changes it builds as `-dirty` |
| `intake.env`, `start-intake.ps1`, `start-watcher.ps1` | No | Named in `.gitignore`: start scripts and environment files that exist on a machine and nowhere else |
| The board's own settings | In the database | Engines, models, prices, intake and workspace settings. Already in one place |

### 2.3 What goes wrong between them

Each row is read from the code at `85bb965`. The last column says which rows the evidence review on pull request #148 also ran, on 2026-12-20: Windows 11, Node 26, a throwaway clone with its own databases and ports. Its comment on the pull request lists the runs.

| # | Problem | Evidence | Run or read |
|---|---|---|---|
| 1 | **A rebuild changes what a process starts next, not what it runs. The client is the exception.** A process keeps the build it loaded, and nothing restarts it. The board serves the client from disk on every request, so after a rebuild the old board serves the new bundle, and while the client is built `/` can answer 404 | Core reads the stamp once (`core/src/buildVersion.ts:206`). `af` only prints a note when `dist/` is older than the source (`prepareBuildIfNeeded`). The client: `web/server/static.ts:22`, and the client build empties its output folder (`web/vite.config.ts:13`) | Run: the same board process served the new bundle after a build, and `/` answered 404 in 1 of 13 samples during it |
| 2 | **`af restart --build` is the one tool for it, and it is thin.** It reaches only what `af` tracks. It stops the parts before it builds, so the board is down for the build. A failed build leaves everything stopped. Since #149 it first checks that the configs are there, and stops nothing when one is missing | `runRestart` checks the configs, calls `runStop`, then `runStart`, which builds first and throws when the build fails (`cli/src/commands/lifecycle.ts:565`) | Run: both parts stopped, the build failed, the state file empty, the board unreachable |
| 3 | **A failed build leaves `dist/` as no build at all.** The build removes the stamp first. The compiler still writes the new code, the package with the error included. The client keeps the bundle of the build before. `af start` then runs that output without a word, as an "unversioned build" like every build today | Root `package.json`, script `build`: remove the stamp, `tsc -b`, stamp, client, each only when the step before succeeded. No `tsconfig` sets `noEmitOnError`. `checkBuildState` looks only at whether the files exist and how old they are (`cli/src/runtime.ts:165`) | Run |
| 4 | **A dispatcher on the old build starts sessions from the new one.** It resolves the path of the MCP server once, when it starts, and each session loads that file as it is on disk then. So one task runs on two builds. The same holds for core's Antigravity runner, under a dispatcher and under a reviewer | `dispatcher/src/index.ts:73` and `:76`, `reviewer/src/index.ts:116`. The comment at `dispatcher/src/index.ts:70` calls it intended | Run for the MCP server: under an old dispatcher and an old board the session's MCP server reported the new build. The runner: read |
| 5 | **Any process that opens the database migrates it.** After a rebuild that adds a migration, the first worker's MCP server in db mode (problem 4) moves the schema under a board and supervisors on the old build. So do `af status`, `af doctor`, `npm run token`, an interactive session's MCP server and a db-mode supervisor that a person starts | `openCore` always runs the migrations (`core/src/index.ts:385`). Callers: `mcp/src/index.ts:52`, `cli/src/commands/lifecycle.ts:640`, `cli/src/commands/doctor.ts:370`, `web/server/mintToken.ts:16`, `cli/src/commands/init.ts:262` (only when it mints a token), and each supervisor's `index.ts` in db mode | Run: `af status`, `af doctor` and `npm run token` each took a database from schema 42 to 43, and so did a worker's MCP server under an old board and an old dispatcher. The others: read |
| 6 | **The database path is named in many places:** the manifest, `AGENTFACTORY_DB` (which wins over the manifest), the `--db` flag, four supervisor configs, `.mcp.json`, `start-board.ps1 -Database`, and a default relative to the working directory in three entry files. Supervisors ignore `AGENTFACTORY_DB`, so `af up --db other.db` moves the board and leaves the supervisors on the file their configs name. `--port` does the same to a local supervisor in board mode | `cli/src/manifest.ts:143`. Each supervisor's `index.ts` resolves `config.db`. The defaults: `web/server/index.ts:8`, `web/server/mintToken.ts:15`, `mcp/src/index.ts:14`. `af doctor` warns, and does not fail, on a difference (`cli/src/commands/doctor.ts:91`) | Run: after `af start --db other.db` the board saw no supervisor, and the supervisor kept its heartbeat in the file its config names. `af doctor --db` warned and exited 0 |
| 7 | **`af status` and `af restart` do not know what a stack was started with.** They read the manifest again, not the `--db` and `--port` of the start. After a start on another port the status view shows a healthy board as "starting/unhealthy" on the manifest's port, and a restart without the flags moves the board back. `af stop` needs neither: it goes by the PIDs | `runStatus` resolves its plan without flags (`cli/src/commands/lifecycle.ts:632`). `runRestart` passes on only the flags of the restart itself | Run for the status view. The restart: read |
| 8 | **`.env` reaches a part only through `af`.** A git host token or a board token kept there is missing under entry points 3 and 5 to 7 | `cli/src/env.ts` is the only loader | Read |
| 9 | **Sign-in depends on the entry point.** `start-board.ps1` forces token sign-in. `af` and `npm run web` default to none | `start-board.ps1:27`, `web/server/index.ts:11`, `cli/src/manifest.ts:35` | Read |
| 10 | **Nothing brings back a part that died.** A supervisor exits on purpose on any unhandled error, and a board-mode supervisor exits when the board does not answer at its start | `installCrashGuard` (`core/src/supervisorRuntime.ts:83`). The `supervisor_down` alert and the red dot in the Live view tell a person | Run for the supervisor that finds no board: exit 1. The crash guard: read |
| 11 | **`af` knows a process by its PID alone.** After a reboot a PID in the state file can belong to another program | `isPidAlive` is `process.kill(pid, 0)` (`cli/src/state.ts:68`) | Run: with the PIDs of two unrelated processes in the state file, `af status` said "running", `af start` said "already running" and started nothing, and `af stop` ended both |
| 12 | **Nothing keeps a second copy from starting.** `af up` guards the board's port and nothing else. `af up --only intake` beside an intake that `af start` had started ran both on one database. The state file kept the second, and after `af stop` reported everything stopped the first still ran | `runUp` checks the port only (`cli/src/commands/lifecycle.ts:211`). `runStart` skips a part whose PID is alive | Run |
| 13 | **A stop is a kill, and nothing can ask a part to finish.** On Windows `af stop` ends a part with `taskkill /T /F`, and its sessions with it. The `af` commands are separate processes that know a running stack only by the PIDs in the state file | `terminatePid` (`cli/src/runtime.ts:440`), `killProcessTree` (`core/src/supervisorRuntime.ts:33`) | Read |
| 14 | **The parts of `af up` die with it, at once.** Killing only the `af up` process ended its supervisor within 3 seconds. The board ended the same way under a stand-in parent that holds its output pipes as `af up` does. So a launcher that dies stops every part and every session, with no drain | `af up` starts its children attached, with their output on pipes (`cli/src/commands/lifecycle.ts:248`) | Run, on Windows. Linux: not checked |
| 15 | **A session that ends without claiming is started again on every poll.** A clean exit without a claim gives the attempt back, and the task is still queued at the next poll. When the agent CLI exits non-zero instead, an attempt is spent. The dispatcher sees only the CLI's exit, never why its MCP server stopped | `dispatcher/src/dispatcher.ts:1133` (the clean exit) and `:1129` (`recordUnclaimedFailure`) | Run for the clean exit: 7 sessions in 35 seconds at a 5 second poll, same attempt number. The non-zero exit: read |
| 16 | **A part in dev mode is two builds:** its own source through `tsx`, and core from the last build. The interactive MCP server runs this way while a dispatched worker gets `dist/`. `npm run af` runs the CLI this way too | `core/package.json` exports point at `dist/`. Root `package.json`, script `af` | Run: the CLI through `tsx` printed the stamp of core's last build |
| 17 | **`af status` sees one machine.** It probes `127.0.0.1` and reads heartbeats from the local database file. On a supervisor-only machine it shows neither the board's build nor a heartbeat | `runStatus` (`cli/src/commands/lifecycle.ts:628`) | Read |
| 18 | **A fresh clone cannot run `af`.** With dependencies installed and no build, `npm run af -- --version`, `npm start` and `npm run init` fail with `ERR_MODULE_NOT_FOUND`. The CLI can build a missing `dist/`, and never gets that far | `cli/src/index.ts:3`, and `core/package.json` exports point at `dist/` | Run |
| 19 | **The Vite dev client always talks to port 8787.** `npm run web:dev` beside a board on another port reaches no board, or another one | `web/vite.config.ts:9` | Read |

### 2.4 The claims in #147, checked

Read from the code, unless a row says "run".

| Claim | Result |
|---|---|
| There is no single launcher: units, `af start`, `npm run dispatcher` and a worker's MCP server each start processes | True, and the list is longer: table 2.1 |
| Processes run a `dist/` that can be older than the checkout | True |
| Nothing is refused by version | True. Only a missing capability name refuses (status 426 at `whoami`, `web/server/routes/agentOps.ts:111`). Another build is a warning in the log and a mark in the Live view |
| The handshake runs once, when a board-mode supervisor starts. A db-mode supervisor and an MCP session never do it | True. The MCP entry has no handshake at all |
| A long-running supervisor or MCP session can stay on an old build | True. The reverse also happens and is not in #147: problem 4 |
| An MCP session reports its build only to its agent host | True (`mcp/src/server.ts:50`). The board stores nothing about it |
| A browser tab keeps its old client bundle, and the page foot shows the server's build | True. The bundle carries no build of its own (`web/vite.config.ts`), the foot polls `GET /api/build`, and nothing asks for a reload. Two things more. The client build empties its output folder and the bundle has one lazily loaded part, so an old tab that asks for that part after a rebuild is answered with `index.html` (`web/server/static.ts:24`; run: status 200, `text/html`). And an old board serves the new bundle after a rebuild (problem 1) |
| `watcher.config.json` is the one machine config that is tracked | No longer. #149 stopped tracking it, so no supervisor config is tracked. `.mcp.json` is tracked: it holds one machine's database path, and a machine that changes it builds as `-dirty` |
| Until a tag exists every build is "unversioned" | True, and none exists: `git ls-remote --tags origin` is empty, and every build was stamped `0.0.0` (run). Two unversioned builds compare as equal, so the mark for another build cannot appear today |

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
| Every part on a machine on one build | No. Shown, not enforced | Partly. Started together, free to drift | Yes, in `dist` mode. Checked at every start | Yes, on the board machine | Yes |
| Restart after a pull and rebuild | By hand, per part | One command. Sessions in flight are killed | One command: drain, build, restart | One restart. Sessions in flight are killed | An update step |
| Version handed in or checked at launch | Neither | Neither | Checked. A child on another build exits | Not needed inside the process | Handed in by the package |
| Machine configuration in one place | No | Partly. Four configs still name the backend | Mostly. The backend and the clone paths are named once and passed on. Tuning stays in each config | Yes | Yes |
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

- Reads one machine file. The backend (the database file, or the board's address and a token) and this machine's clone paths are named there once. Every part reads them the same way, also a part that a person starts by hand.
- Is the only launcher of its checkout. A second `af up` or `af start` is refused and names the one that runs.
- Can be reached by the other `af` commands. `af stop`, `af status`, `af restart` and `af upgrade` ask the running launcher and no longer act on PIDs. The launcher can ask a part to finish, which no signal can do on Windows.
- Starts the board when this machine has one, waits for `/health`, then starts the supervisors, as today.
- Restarts a part that exits, with a growing wait. After repeated quick failures it stops trying and says so in `af status`.
- Checks the build. Before each start it compares the stamp on disk with the one it loaded, and hands each part the expected build. A part that loaded another build exits with one line that names the fix. **Confirmed by the owner on 2026-12-20:** a part on another build than the launcher that started it exits. The check applies to `dist` mode, and a part in dev mode reports "dev" as its build. How the check is made, and what a part says as it exits, are proposed.
- `af upgrade`: one deliberate step that pauses claiming, lets sessions finish, fetches and fast-forwards, builds, and then switches over, the launcher first. Its successor starts from the new build and starts the parts, because a part on another build than its launcher exits. Nothing is started from a build that did not finish. Where the build is made, and so what a failed one costs, is open question 5. **Confirmed by the owner on 2026-12-20:** a drain waits 20 minutes for sessions in flight, with a flag to skip the wait. `af upgrade` and its steps are proposed.
- `af install` writes the one unit or logon task that starts `af up`, and that starts it again when it exits. **Confirmed by the owner on 2026-12-20:** on Windows the start is at logon, in the user's session. One unit on Linux is the recommendation in open question 1 and is not confirmed. `af install` is proposed.

**What this write-up would not do (proposed, except where a line says confirmed).**

- **Not C and not D**, for the costs in section 3. The owner's choice of B settles this one.
- **Not tell a part its version at launch.** Git describes the checkout. A process runs `dist/`, which can be older. The stamp written by the build stays the truth. The launcher hands in the expected build, and each part compares it with the stamp it loaded.
- **Not restart or pull by itself.** **Confirmed by the owner on 2026-12-20:** the launcher does not restart when it sees a new build on disk and does not pull on a schedule. This document's reason for recommending it: a build in the checkout must not end sessions in flight because a file changed. `af upgrade` as the one deliberate act is proposed.
- **Not refuse a supervisor on another machine by its version** as part of this work. Refusing needs both machines upgraded together. **Confirmed by the owner on 2026-12-20:** such a supervisor keeps today's warning, until `af upgrade` has run on two machines a few times. What follows after that is not decided.
- **Not move supervisor tuning into the machine file.** Models, engines and intake settings already live on the board. The config files keep what is left.
- **Not adopt a general process manager.** Windows and Linux would be supervised by different tools, and the build check and the drain would still have to be written. None was evaluated.

## 6. What no launcher reaches

| Out of reach | Why | What reaches it instead |
|---|---|---|
| An agent host's MCP session | The agent host starts it and is its parent. It lives until that session reconnects | The MCP server checks itself: on a tool call it compares the build it loaded with the stamp on disk (db mode) or the board's `buildVersion` (board mode) and says so in its answer. A session started through `tsx` is a dev-mode part and has no build to compare (open question 4). Task 4 |
| An open browser tab | It runs the bundle it loaded | The client checks itself: the bundle carries its build, the page compares it with `GET /api/build` on the poll it already makes, and shows a reload notice. Task 5 |
| A part on another machine | A launcher owns the processes of its own machine | That machine's launcher and its own `af upgrade`. The board already marks a supervisor on another build |
| A part that a person starts by hand (`npm run <supervisor>`, which stays for development) | The launcher did not start it | Its own checks. It reads the machine file itself (task 16), refuses a database whose schema is behind its build (task 2), and a dispatcher or a reviewer holds when the build on disk is not its own (task 3) |
| A session already running | It cannot be moved to a new build | Drain: let it finish before the restart, up to a time limit. Task 14 |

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
- **Windows: start at logon in the user's session, or as a service before logon?** (Was question 6.) Confirmed: at logon, in the user's session. This document's reason for recommending it: the agent CLIs use that user's sign-ins.
- **Which entry points stay?** (Was question 7.) Confirmed: the `*:dev` scripts and `npm run <supervisor>` stay for development. `start-board.ps1` and `npm run supervisors` go once `af` covers them.
- **Is dev mode a way to run for real?** (Was question 8.) A part in dev mode is its source at start plus core's last build, so the build check cannot vouch for it. Confirmed: the check applies to `dist` mode, and a dev-mode part reports "dev" as its build.

Each answer fixes what it says and no more. How it is built is proposed (sections 5 and 8).

### Open

Eight are open. Questions 1 and 2 were questions 2 and 5 among the eight and were renumbered when the six answers were settled. Questions 3 to 8 came out of the evidence review of this document on 2026-12-20. None of the eight is confirmed. A recommendation below is this document's proposal. Where a question has none, the document cannot argue for one yet.

1. **Linux: what do today's units start, and should one unit run the launcher, or should `af install` write one unit per part?** Recommended: one unit. Units per part give `systemctl` per part and lose the drain and the shared build check. The recommendation is not confirmed: what today's units start is still unknown (section 9).
2. **Should local supervisors go through the board** (board mode against `localhost`), so that only the board opens the database? It makes "only the board migrates" true by construction. The launcher would then have to mint and hold the service tokens. A yes changes task 16 and covers most of task 2. This question has no recommendation.
3. **Does the stack that does the daily work run in dev mode, and should it?** The confirmed answer on dev mode stands as it is: the build check applies to `dist` mode, and a dev-mode part reports "dev". So on a stack that runs through `--dev` or the `*:dev` scripts, the build check at launch (task 12) and the dispatcher's hold (task 3) do nothing. Which mode each machine runs today is not known here (section 9). The choices:
   - (a) The daily stack runs in `dist` mode, and dev mode is for work on AgentFactory itself. The checks then cover the daily stack, and a change reaches it through a build.
   - (b) The daily stack stays in dev mode. This design then gives it one launcher, restart, drain and one machine file, and no build check. A pull changes the code of the next part or session that starts.

   Recommended, not confirmed: (a). Every statement this document makes about builds holds in `dist` mode only.
4. **What does an agent host's own MCP session run?** The tracked `.mcp.json` starts it with `npx tsx`. Under the confirmed answer that makes it a dev-mode part: it reports "dev", and the build check does not apply to it. Task 4 was written for this session, and it compares a build that this session does not have. The choices:
   - (a) `.mcp.json` starts the server from `dist/`, as a dispatched worker's is started. The session then has a build, and task 4 works for it. It needs a build before the first session. The `tsx` form needs one too, because core is always loaded from `dist/`. Work on the MCP server itself keeps `npm run mcp:dev`.
   - (b) `.mcp.json` stays on `tsx`. The session says that it runs in dev mode and compares nothing, so nothing tells a person that it is behind.

   Giving a `tsx` session a comparison of its own would change the confirmed answer. That is the owner's to do and is not proposed here. One more point belongs to this question: whether a session that is behind only says so, or also refuses a write. The three confirmed answers on a different build do not name an agent host's session. Recommended, not confirmed: (a). No recommendation on refusing a write.
5. **Where does `af upgrade` build?** Today a build writes into the `dist/` that runs. While a build runs, and after a failed one until someone repairs it, nothing on disk is the build the launcher runs (2.3, problems 1 and 3). Under the confirmed answer a part that dies then stays down. The choices:
   - (a) In place, with a way back. `af upgrade` drains first, so that nothing is in flight while `dist/` changes. After a failed build it goes back to the commit it came from and builds that again. Nothing changes in how the packages find each other. The gap lasts for each build, and for two builds after a failure. For that time the board serves a client that is not its own, or is stopped.
   - (b) Into a separate output that is switched over only when the build succeeded. What runs and what can be restarted stay one build until the switch, and a failed build disturbs nothing. The packages find each other's compiled code through the workspace links, and the board finds the client beside its own compiled file. So a separate output means a second checkout per build, or a change to how every package finds `dist/`. A second checkout does not hold the machine's own files (the machine file, `.env`, the supervisor configs, the database), so the launcher would have to pass them on.

   No recommendation. (b) is the only choice under which what runs can always be restarted, and what it costs was not tried (section 9). Under either, an upgrade that changes dependencies has to install them. The first draft left that step out.
6. **Where is "claiming is paused" held, and who lifts it?** `af upgrade` pauses claiming, and nothing in the code can do that today. The pause keeps new sessions from starting while `dist/` changes. Only a dispatcher and a reviewer start sessions from `dist/`. An interactive session claims work and starts nothing. The choices:
   - (a) In the launcher. It tells its dispatcher and its reviewer to take no new work and keeps that in its state file, so that a successor and `af status` know. It reaches what starts sessions on this machine, and needs no token and no change in core. It does not reach an interactive session's `get_next_task` or a supervisor that a person started by hand, and the board does not show it.
   - (b) On the board, for one machine. Core refuses a claim or a reservation from a host that is paused, the way it already holds tasks for a worker host or a failing credential. It reaches every claimer on that machine, also an interactive session, and the board can show it. It needs a change in core and on the board, and `af` needs a token to set it on a machine that reaches the board over HTTP.
   - (c) On the board, for every machine. One switch. One machine's upgrade then stops the others.

   Under each, an `af upgrade` that succeeded lifts the pause, and a pause that a failed upgrade leaves is lifted by a person (`af resume`). Recommended, not confirmed: (a). It covers what the pause is for and is the smallest. (b) if the board should show it.
7. **When the launcher dies, do its parts die with it?** Today the parts of `af up` end within seconds of it, by way of their broken output pipes, with no drain (2.3, problem 14, run on Windows). The choices:
   - (a) They die with it, on purpose, and the same on Linux. A part notices that its launcher is gone, stops its sessions and exits. The unit or the logon task starts a new launcher, which starts everything fresh. There is one owner at any time and nothing to take over. A launcher that crashes is then an undrained stop of every session on that machine.
   - (b) They keep running, and the next launcher takes them over. Sessions survive a launcher crash. It needs parts that run detached, a launcher that finds them again and checks their build, and a channel that a part can open again to a new launcher.

   Recommended, not confirmed: (a). The launcher is the part with the least in it to fail, and (b) is the hard half of a process manager.
8. **Does a session that the drain ends spend an attempt?** The confirmed answer sets the wait: 20 minutes, with a flag to skip it. The example config allows a session 60 minutes and a task two attempts, so a drain will end sessions, and two upgrades can end the same task twice. Today nothing gives the attempt back when a session is killed with its task in progress: a timeout and a crash both spend it (`releaseAndRetry`, `dispatcher/src/dispatcher.ts:1364`, read). The choices:
   - (a) It spends an attempt, as a timeout does. Nothing new to build. Upgrades alone can then skip-list a task, which waits for a person.
   - (b) It spends none. The attempt is given back, as it already is when a person cancels a task, and the task returns to the queue with a note that a drain ended its session.

   The same choice holds for a session that the flag ends at once. Recommended, not confirmed: (b). The attempt budget bounds a task that fails by itself, and a drain is the operator's act.

## 8. Tasks, in build order

For reading B, the one the owner confirmed. The tasks themselves are proposed, and none is on the board. Where a task rests on one of the six answers the owner confirmed on 2026-12-20 (section 7), its row says which part is confirmed, and the rest of that row is proposed like the others.

The evidence review found that four tasks could not be built as written and that two were several tasks each. So the list was split and reordered on 2026-12-20, from eleven tasks to nineteen. "Was" gives the number a task had before. The last column names what a task waits for: another task, or an open question of section 7. A task that waits for an open question is written for this document's recommendation where there is one, and is not to be built before the owner has answered.

Tasks 1 to 5 do not depend on the launcher. Tasks 3, 4 and 5 need task 1.

| # | Task | Done when | Waits for |
|---|---|---|---|
| 1 | **The identity of a build** (was part of 4) | The stamp carries an identity of the build beside the version. It changes whenever the compiled code changes and only then, so two unversioned builds differ and a rebuild that changes nothing stays the same build. Proposed: a hash over the compiled output. A random id would make every rebuild a new build, and a commit id would miss a rebuild of a checkout with uncommitted changes. A process reads the identity once, as it loads, like the version. The version stays what compares two machines, because one commit must read the same on both. That comparison can fire only once a release tag exists (2.4). Whether the hash is also the same on two machines was not checked (section 9) | Nothing |
| 2 | **Only the board migrates a database that exists** (was 1) | `af status` and `af doctor` open the database without applying migrations and say when its schema is behind or ahead of the build. A database that exists is migrated in one place: by the board, when it starts, and by `af upgrade` once that exists. Every other opener refuses to work when the schema is behind its build and says that the board has to start on this build first: `npm run token`, `af init`, the MCP server in db mode, also an interactive one, and a db-mode supervisor, also one that a person starts. `npm run token` and `af init` still create a first database. This replaces "while a board answers on the port", which misses a board on another port and trusts a board on another database | Nothing. A yes to open question 2 covers the supervisors without it |
| 3 | **A dispatcher and a reviewer hold when the build on disk is not theirs** (was 5) | Before it reserves a task, a dispatcher compares the build it loaded with the one on disk. On a difference it reserves nothing and starts no session, and says so in its log and its heartbeat. The task waits and no attempt is spent. A reviewer does the same before a review. That covers what both start from `dist/` on disk: the worker's MCP server and core's Antigravity runner. The dispatcher also passes on the build it runs, and an MCP server on another build exits before it opens the database. That exit is the backstop for a build that lands between the check and the start. The dispatcher cannot see why an MCP server exited. So when a session ends without a claim it looks at the disk again, and on a difference it gives the attempt back and holds, and does not start the session again at the next poll. **Collision with the confirmed dev-mode answer:** a dispatcher in dev mode reports "dev", and its workers' MCP server always comes from `dist/`, so the two can never be one build. Built under that answer as it stands: a dev-mode dispatcher makes no check and passes no expected build, and its workers' MCP server then makes none either. **Confirmed by the owner on 2026-12-20:** a worker's MCP server on another build than its dispatcher exits before it opens the database, and the task waits without spending an attempt | Task 1. Open question 3 decides whether it does anything on the daily stack |
| 4 | **An MCP session says when it is behind** (was 10) | On a tool call an MCP server in `dist` mode compares the build it loaded with the one on disk (db mode), or its version with the board's (board mode), and says so in its answer. **Collision with the confirmed dev-mode answer:** the session this task was written for is started by the tracked `.mcp.json` through `tsx`. That makes it a dev-mode part: it reports "dev", and the build check does not apply to it. Built under that answer as it stands: a dev-mode session says that it runs in dev mode and compares nothing. Until open question 4 is answered, this task does nothing for the session it was written for | Task 1, open question 4 |
| 5 | **A browser tab says when it is behind** (was 11) | The client bundle carries the identity of its build. The page compares it with the board's and shows a reload notice. When a reload does not help, because an old board serves a newer bundle from disk, the page says that the board needs a restart. A request for a script that no longer exists is not answered with `index.html` | Task 1 |
| 6 | **`af` runs from `dist/`, and a fresh clone can start** (was part of 4) | `npm start`, `npm run af` and the other `af` scripts run the CLI from `dist/`, so the launcher is a `dist`-mode part with a build of its own. In a clone with dependencies and no build they build first and then run. Today they fail there (2.3, problem 18), so this is new work and not kept behaviour. `--dev` still starts the parts through `tsx` | Nothing |
| 7 | **One launcher per checkout, known by more than a PID** (was part of 3) | The state file records the launcher and each part by PID and start time, so a reused PID is not taken for a part. A second `af up` or `af start` in the same checkout is refused and names the launcher that runs, whatever parts it was asked for | Nothing |
| 8 | **The `af` commands reach the running launcher** (new) | `af stop`, `af status`, `af restart` and `af upgrade` ask the running launcher over a local endpoint that only this machine's user can open. Proposed: a named pipe on Windows and a socket file on Linux, under `.agentfactory/`. They no longer act on PIDs, and they take the database and the port from the launcher that runs, not from the manifest. The launcher can ask a part to stop claiming and to finish. Proposed: Node's own channel between a parent and its child. With no launcher running the commands say so | Task 7 |
| 9 | **`af up` restarts a part that dies** (was part of 3) | A part that exits is restarted with a growing wait, and after repeated quick failures is left down and reported. `af start` runs the same parent detached | Task 7 |
| 10 | **A part does not outlive its launcher** (new) | Written for the recommendation of open question 7. A part notices that its launcher is gone, stops its sessions as the crash guard does, and exits. It does so on purpose and the same on Windows and Linux, not by way of a broken pipe. The next launcher has nothing to take over | Task 8, open question 7 |
| 11 | **`af status` shows the launcher** (was part of 3) | `af status` shows the launcher, and for each part its state, its restarts and its build, and whether claiming is paused. `docs/architecture.md` draws the launcher | Tasks 8 and 9 |
| 12 | **Build check at launch** (was part of 4) | Before each start the launcher compares the stamp on disk with its own and hands the expected build to the board and the supervisors, and each exits on a difference. A part is not started, and not restarted, from a build on disk that is not the launcher's. The launcher says so instead. It warns when the checkout is ahead of the build. **Confirmed by the owner on 2026-12-20:** a part on another build than the launcher that started it exits; the check applies to `dist` mode, and a part in dev mode reports "dev" as its build | Tasks 1, 6 and 9. Open question 3 decides whether it does anything on the daily stack |
| 13 | **Claiming can be paused** (new) | Written for the recommendation of open question 6. The launcher tells its dispatcher and its reviewer to take no new work, and keeps that in its state file. An `af upgrade` that succeeded lifts it. A pause that a failed upgrade leaves is lifted by a person with `af resume`. `af status` says since when claiming is paused and why. An interactive session's `get_next_task` is not paused, because no launcher reaches it (section 6) | Task 8, open question 6 |
| 14 | **Drain** (was 6) | On a message from the launcher a dispatcher and a reviewer stop claiming, finish their sessions and exit. `af stop` and `af restart` drain within a time limit. A flag keeps today's immediate stop. What the limit or the flag costs a task whose session it ends is open question 8. Written for its recommendation: no attempt is spent, and the task returns to the queue with a note. **Confirmed by the owner on 2026-12-20:** a drain waits 20 minutes for sessions in flight, with a flag to skip the wait | Task 8, open question 8 |
| 15 | **`af upgrade`** (was 7) | One command does all of it: pause claiming, drain, fetch and fast-forward, install dependencies when the lock file changed, build, switch over, and report the build before and after. Nothing is started from a build that did not finish. At the switch the launcher is replaced first: its successor starts from the new build and starts the parts, because a part on another build than the launcher that started it exits. The successor lifts the pause. After a failed build the parts run again on the build from before and claim again. When that cannot be done, the command says what is stopped, that claiming is paused, and that `af resume` or the next `af upgrade` lifts it. Where the build is made is open question 5, and it sets the order. Into a separate output, the build comes first and a failed one disturbs nothing that runs. In place, the drain comes first, and the way back is the commit the upgrade came from, built again | Tasks 12, 13 and 14, open question 5 |
| 16 | **One machine file** (was 2) | `agentfactory.json` names the backend once (`db`, or `board` with a token variable), the host name, and this machine's clone paths, which today are repeated in up to four configs. Every part resolves them the same way, through one reader in core: what the launcher passed on, or else the machine file. So a supervisor that a person starts with `npm run <supervisor>`, which stays, reads the machine file itself. So does the MCP server, and the tracked `.mcp.json` stops naming one machine's database path. A supervisor config may leave the backend out. One that names another backend is refused at start, and `af doctor` fails on it. `--db` and `--port` move every part or none | Task 9, open question 2 |
| 17 | **`af install` and `af uninstall` on Windows** (was part of 8) | One logon task that starts `af up` from this checkout, and starts it again when it exits. It prints what it wrote and never edits a task it did not write. **Confirmed by the owner on 2026-12-20:** on Windows the start is at logon, in the user's session. One unit on Linux is the recommendation in open question 1 and is not confirmed | Task 9 |
| 18 | **`af install` and `af uninstall` on Linux** (was part of 8) | The unit, or the units, that start `af up` from this checkout and start it again when it exits. It prints what it wrote and never edits a unit it did not write | Task 9, open question 1. Blocked until the owner has answered |
| 19 | **One entry point in scripts and docs** (was 9) | README, `CLAUDE.md` and the site name `af` as the way to start, stop and upgrade. `start-board.ps1` and `npm run supervisors` are gone. A machine that moves over from `start-board.ps1` keeps token sign-in: that script forces it and `af` defaults to none, so the move sets `authMode` to `token` in the machine file. A note says how a machine with its own units or start scripts moves over. **Confirmed by the owner on 2026-12-20:** those two entry points go once `af` covers them, and the `*:dev` scripts and `npm run <supervisor>` stay for development | Tasks 9 and 16 |

## 9. Not checked

- **The systemd user units, and the start scripts a machine keeps for itself.** None is in the repository on any branch. `start-intake.ps1` and `start-watcher.ps1` are only named in `.gitignore`. Their commands, environment files and restart policy are unknown here. Everything in this document about Linux is what the code offers a unit, not what the units do.
- **An agent host's own MCP config outside the repository.** A person can point an agent host at this MCP server from a file this repository never sees.
- **Which entry point each machine uses today,** and whether the stack that does the daily work runs in dev mode. Open question 3 rests on it.
- **What was only read, and Linux.** The evidence review ran sixteen statements on Windows 11, and section 2.3 says which rows. Nothing was run on Linux, and nothing was run for this document itself. Read and not run: the `.env` loader, the sign-in default, the crash guard, `af status` on a supervisor-only machine, the Antigravity runner under an old dispatcher, a non-zero exit before a claim, a restart after a start on another port, the attempt that a killed session spends, and the rows of 2.4 that do not say "run".
- **The follow-up to #149.** #149 is merged, and section 2 describes the code with it. A follow-up is under way and may change the handling of the watcher's config again. It is not described here.
- **Whether one commit compiles to the same output on two machines.** Task 1 keeps the version for comparisons between machines because of it.
- **What a second checkout per build costs, and what an install of changed dependencies does under running parts.** Open question 5 rests on both.
- **What a part does on Linux when its launcher dies.** The run was on Windows.
- **macOS.** The CLI's README names it. This document covers Windows and Linux only.
- **Third-party process managers.** Not evaluated.
