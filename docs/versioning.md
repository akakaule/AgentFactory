# Versioning

AgentFactory has one version for all its parts. The board, the four supervisors, the MCP server and
the CLI are built from one checkout by one `npm run build`, so they share one number.

## What a version means

[SemVer 2.0](https://semver.org/), read for software that is run from a checkout:

- **Major.** A change a deployment cannot take with pull, rebuild and restart alone: a step by hand,
  or data an older build cannot go back to.
- **Minor.** New features and additions.
- **Patch.** Fixes only.

Before 1.0.0 a minor may carry a breaking change.

## Where the version lives

Only in the release tag, `vX.Y.Z` on `main`. No file is edited to release: the `package.json` files
hold the placeholder `0.0.0`.

| Build | Gets its version from |
| --- | --- |
| `npm run build` | What `git describe` says about the checkout. The build writes it to `packages/core/dist/build-version.json` as soon as the code is compiled, before it builds the client |
| `npm run build` with `AGENTFACTORY_BUILD_VERSION` set | That value. It wins over git, for a build where git cannot say: a source archive, a container without `.git` |
| `npm run build` that fails in the compile | Nothing. The build removes the last stamp when it starts, so it is `0.0.0`, shown as "unversioned build" |
| A compile on its own: `tsc -b`, one package's `build` script | Nothing. It writes no stamp, and code compiled after the stamp was written makes the build `0.0.0`: the stamp would name a build that is no longer the code beside it |

`npm start`, `npm run af -- restart --build` and `start-board.ps1 -Build` build with `npm run build`,
so they stamp too.

A stamp counts as older than the code when a compiled file of any package is newer than it. A copy
of a checkout that did not keep the file times can therefore read as unversioned: build it again.

What git gives:

| Checkout | Version |
| --- | --- |
| The tagged commit `v0.1.0` | `0.1.0` |
| Three commits after it | `0.1.0-3-g1a2b3c4d5e6f`: the tag, the distance and the commit |
| Either, with uncommitted changes to tracked files | The same with `-dirty` at the end: `0.1.0-dirty` |
| No release tag reachable, no git, or a source tree that is not a checkout of its own | None. The build is `0.0.0` |

- **The commit is always twelve digits.** Versions are compared as text, and left to itself git
  picks the length from the size of each clone, so one commit would read differently on two machines.
- **`-dirty` means the build is not exactly that commit.** Only files git tracks count. What a
  machine sets up for itself is ignored by git and never marks a build: see
  [Local config files](#local-config-files).
- **Only a tag of the exact form `vX.Y.Z` is a release tag.** Any other tag is passed over, also one
  that begins like a release tag (`v0.2.0rc1`, `v0.2.0-rc.1`, `v0.1.0.1`), and the nearest release
  tag behind it is used.
- **No release tag is reachable** before the first one is cut, and in a shallow clone that did not
  fetch it (`git fetch --unshallow --tags`, then build again).
- **The checkout must be the source tree's own.** A source tree without git history that lies inside
  another repository does not take that repository's version.

A checkout that gets no version still builds and runs. A missing stamp is different: `npm run build`
removes it first and writes it when the compile is done, so `npm start` and `npm run af` take code
without a stamp as a compile that may not have finished and refuse it. `npm run stop`
(with no further arguments) and `npm run logs` are still tried when the compiled CLI is present.

## A process reports the build it started from

Every process reads the stamp once, when it starts, and keeps it until it stops. So the number is
the build a process actually runs:

- A checkout that was pulled but not rebuilt still reports the old version.
- A process that was not restarted after a rebuild still reports the old version.

After a pull: build, restart everything, and the board shows the new version.

The `*:dev` scripts run a package's own source through `tsx` but load core from its build, so they
report the version of the last `npm run build`.

## Where it is shown

- **The board.** At the foot of every page: `AgentFactory 0.1.0`. The foot is set in capitals; its
  tooltip gives the version as git wrote it.
- **The Live view.** A supervisor's tooltip names its version. A supervisor that runs another build
  than the board shows its version on its chip. A running supervisor that reports no version shows
  "build not reported": it was started from a build from before builds had a version.
- **The HTTP API.** `GET /api/build` answers `{ "version": "0.1.0" }`. `GET /health` answers it as
  `buildVersion`; its `version` is the change signal the page polls, which says when the data last
  changed and is not a version of the software. `/health` asks for no sign-in, also on a board that
  asks for a token everywhere else, so the build version in it is public. That is on purpose:
  `npm run status` and a watchdog read it without a token. `/api/build` sits behind the sign-in like
  every route the page calls.
- **The supervisors.** Each logs its version when it starts and sends it with every heartbeat. A
  supervisor that talks to a board over HTTP gets the board's version in the startup handshake and
  warns when the two differ.
- **The MCP server.** It tells an agent host its version when the host connects.
- **The CLI.** `npm run af -- --version` prints it. `npm run status` shows the build the board runs
  and the one each supervisor last reported, or "build not reported" for a running one that sent none.

## Local config files

What one machine sets up stays out of git: `.env`, `agentfactory.json` and the four supervisor
configs (`dispatcher.config.json`, `reviewer.config.json`, `watcher.config.json` and
`intake.config.json`). `npm run init` writes them, and each supervisor has an example in
`packages/<name>/<name>.config.example.json`. Editing them never marks a build `-dirty`.

A supervisor does not start without its config file, and nothing falls back to settings nobody
chose. What a start does about a missing file depends on what `agentfactory.json` says of that
supervisor:

| `agentfactory.json` | A start without the supervisor's config file |
| --- | --- |
| Turns the supervisor on (`"enabled": true`) | `npm start` and `npm run af -- start` name the file and start nothing: the board does not start either. `npm run af -- restart` does the same, and stops nothing, when that supervisor is one of those it is about to restart |
| Does not name the supervisor, or is not there | The supervisor runs for as long as its config file is found. Without the file the stack starts without it and says so: `Not starting watcher: no config file.` A restart says so too. A stack with nothing else to start says so as well and ends with `No services selected.` |
| Turns the supervisor off (`"enabled": false`) | The supervisor is not started, and nothing is said |

A watcher that is started on its own (`npm run watcher`, `npm run supervisors`) names the missing
file and exits. `npm run doctor` names a missing file for a supervisor that is turned on, and lists
the supervisors a start leaves out. Where the watcher is on or not named and its file is gone, each
of these messages says where its settings come back from before it names `npm run init`, also when
the command leaves the watcher out with `--skip` or `--only`: `npm run init` goes by the stack,
not by the command.

`npm run af -- restart` restarts what is running, whatever `agentfactory.json` says by then, and it
looks only at the config files of what it restarts. It does not start a supervisor that had dropped
out, it says nothing of one that is turned on and not running, and it starts one again that was
running and has since been turned off. When nothing runs it starts the whole stack, as a start
does. A start while anything of the stack runs is refused, so it does not add a supervisor that is
missing either; `npm run af -- restart <supervisor>` does. So after changing which supervisors
run, or after bringing a config file back, use `npm run stop` and then a start. A restart reads `agentfactory.json` before it stops anything, so
with one it cannot read it stops nothing.

`npm run stop`, a start and a restart know only what the CLI started. A watcher that was started
another way (`npm run watcher`, `npm run supervisors`, a service) is stopped and started there.
Starting the stack through the CLI beside it would run a second watcher.

### What `npm run init` does on a machine that is set up

`npm run init` is made for a first setup. On a machine that already runs it keeps what is there,
with the exceptions named here:

- **Config files.** It writes the file names it always wrote, in the checkout:
  `agentfactory.json`, `.env` and the four `<name>.config.json`. For a supervisor that is on it
  writes a starter where that file is missing, `--force` writes over the one that is there, and it
  lists what it wrote and what it kept. A config that `agentfactory.json` keeps at another path is
  the machine's own: `npm run init` writes nothing there, with `--force` or without. Where that
  file is missing it says so: bring the file back, or copy the example there and give `db` as a
  full path, because a relative `db` is read from the folder the config is in. The same goes for a
  file that two supervisors that are on both read: a starter fits one supervisor only, so none is
  written there. An `.env` that is there is written over only when `--force` is given
  and the wizard's question is answered with yes.
- **`agentfactory.json`.** It writes the file again with every supervisor named. What the file said
  stays: a supervisor that was off stays off, the board stays on or off, and a config path stays
  where it pointed. A supervisor the file did not name is written as it ran, on when its config file
  is found and off when not: to run one that is off, turn it on in the wizard. The watcher is the
  exception: where the file did not name it, it is
  turned on, because such a stack ran a watcher for as long as `watcher.config.json` was a tracked
  file.
- **Port, database and sign-in.** They are written as `agentfactory.json` has them, unless the
  shell that runs `npm run init` has `PORT`, `AGENTFACTORY_DB` or `AUTH_MODE` set: those values win,
  and they end up in `agentfactory.json` and in the `.env` that is written where there is none.
  `npm run init` does not read an `.env` that is there; a start reads it before
  `agentfactory.json`. So where `.env` names another database than `agentfactory.json`, a config
  that `npm run init` writes opens another database than the board, and a supervisor on it finds no
  work. Where it wrote a config or a login token and the board runs on this machine,
  `npm run init` says so when it ends. `npm run doctor` warns for each config that points
  elsewhere.
- **Dispatcher and reviewer.** Only a first setup, where there is no `agentfactory.json`, turns them
  on because an agent CLI is found.

With a terminal the wizard asks which supervisors run and offers the above as the answer. Without
one, or with `--yes`, it asks nothing.

**A watcher config it writes is a starter.** It serves every workspace. It is not the file that was
tracked, which left three workspaces out, and not a file a machine edited. So `npm run init` does
not bring a lost watcher config back: the next section does.

### A checkout from when `watcher.config.json` was tracked

`watcher.config.json` was a tracked file once. The commit that stopped tracking it takes the file
out of every checkout that pulls it. So a machine that runs a watcher takes five lines in place of
a plain pull, the same five whether the file was edited there or not.

**Look for a `watcher.config.keep.json` in the checkout first.** If one is there, an earlier try
left it, and line 1 would write over it. It holds the settings this machine had before that try.
The `watcher.config.json` beside it is the repo's old file, unless it was edited since: compare the
two with `git diff --no-index watcher.config.keep.json watcher.config.json`. Put the spare back
with `cp watcher.config.keep.json watcher.config.json` unless the other one is the newer, and then
take the five lines.

```shell
cp watcher.config.json watcher.config.keep.json       # 1. keep this machine's watcher settings
git restore --staged --worktree watcher.config.json   # 2. lets the pull through when the file was edited or staged
git pull                                              # 3. takes the tracked file out of the checkout
cp watcher.config.keep.json watcher.config.json       # 4. put the settings back, whether the pull went through or not
rm watcher.config.keep.json                           # 5. remove the spare
```

They work as written in Git Bash, PowerShell 7 and Windows PowerShell 5.1. Run them as five lines,
one after the other: line 4 has to run when the pull failed too, so do not join them with `&&`.

- **Line 1 or line 4 prints an error:** stop there. They are the two copies, and the line after
  each of them removes what it copied from: line 2 the edit, line 5 the spare.
- **What is kept** is `watcher.config.json` as it is on disk, which is what the watcher reads. A
  version that was staged with `git add` and edited again afterwards is not kept.
- **The pull did not go through** (another local change, no network, a diverged branch): the
  watcher settings are as they were before line 1. Fix what stopped the pull and take the five lines
  again.
- **Line 2 answers that the file is not known to git, and the pull refuses:** the edit was hidden
  from git with `git update-index --skip-worktree`, and nothing has changed. Run
  `git update-index --no-skip-worktree watcher.config.json` and take the five lines again. The same
  answer with a pull that goes through means the checkout already had the removal: the five lines
  then change nothing.

Then build and restart as after every pull. The watcher logs the settings it runs with when it
starts (`[watcher] starting …`), and the build no longer reads `-dirty` for this file.

One more thing is different since the file is no longer tracked. A checkout that never set up a
watcher ran one until then, because the tracked file was always found; it left out the `default`
workspace, so on a new board it served nothing. Such a checkout runs no watcher until
`npm run init` or a copy of the example gives it a config. The same goes for `npm run supervisors`
and `npm run watcher` in a new clone.

#### What a plain pull does without the five lines

- **The file was edited on this machine.** `git pull` refuses (`Your local changes to the following
  files would be overwritten by merge: watcher.config.json`) and changes nothing. Take the five
  lines. If the changes were stashed, as git suggests, `git stash pop` stops with a conflict and
  leaves the edited file in place: finish with `git rm --cached watcher.config.json` and
  `git stash drop`.
- **The file was not edited.** The pull removes it without asking. What runs keeps running: a
  watcher keeps the settings it read when it started, and `npm run af -- restart` names the missing
  file and stops nothing. The next start is where it shows, after `npm run stop`, in a service that
  is restarted, or after a reboot:

  - Where `agentfactory.json` turns the watcher on, `npm start` and `npm run af -- start` start
    nothing until the file is back. The board is down, not only the watcher.
  - Where `agentfactory.json` does not name the watcher, or is not there, the stack starts without
    the watcher and says so.

  Bring the file back as it was:

  ```shell
  git restore --source="$(git rev-list -n 1 HEAD -- watcher.config.json)~1" -- watcher.config.json
  ```

  It held:

  ```json
  {
    "db": "./agentfactory.db",
    "excludeWorkspaces": ["default", "clawpatch-selftest", "reviewboard"],
    "pollSeconds": 60,
    "postMergeChecks": false
  }
  ```

  The command also writes over a starter config that `npm run init` put in its place. It needs the
  commit that removed the file in the clone's history: in a shallow clone that does not reach back
  that far it stops with `could not resolve '~1'`, and the file is written by hand from the lines
  above. It brings back the file as it was tracked, not a file a machine had edited.

`npm start` and `npm run af` run the compiled CLI, so these checks hold once `npm run build` has run
after the pull. Two cases before that:

- **The compiled CLI of a build from before the file was removed**
  (`node packages/cli/dist/index.js`, the `af` bin) still stops the stack first and finds the file
  missing afterwards. If that left the board down, bring the file back, run `npm run build`, and
  then `npm run af -- start`.
- **The same commands on a build from before they ran the compiled CLI** are refused and do nothing:
  what runs keeps running. The message is `No call number was found in …`, or
  `Nothing says that the compile finished: …` for a build from before builds had a version. Run
  `npm run build` first. Only `npm run stop` (with no further arguments) and
  `npm run logs` are still tried on such a build, when the compiled CLI is present.

#### A machine that has already pulled

1. **Does the checkout have the removal?** `git ls-tree --name-only HEAD watcher.config.json` prints
   nothing when it has. If it prints the file name, the pull has not gone through and a plain pull
   is not safe yet: take the five lines.
2. **Pull.** Once the checkout has the removal, a plain `git pull` is safe: git ignores the file
   and a pull leaves it alone. The next `npm run build` brings the checks and messages described above.
3. **Does the watcher run, and on which settings?**
   - `npm run status` shows a watcher that the CLI started (`npm start`, `npm run af -- start`) as
     `running`. One that was started another way (`npm run watcher`, `npm run supervisors`, a
     service) shows as `stopped` there. The age of the last heartbeat in the same line says whether
     a watcher is at work on this board; one that has a `name` of its own in its config, or that
     works on the board of another machine, does not show there. `(no config)` means the config
     file is not where `agentfactory.json` looks for it. If the command is
     refused and says to run `npm run build`, do that and take it again.
   - A watcher runs on the file as it was when it started, and it logs part of it then: the
     database or the board, the workspaces, the poll interval and `postMergeChecks`.

     ```
     [watcher] starting — db …, workspaces all except [default, clawpatch-selftest, reviewboard], poll 60s, postMergeChecks false, …
     ```

     For a stack the CLI started, the log is `.agentfactory/logs/watcher.log`, and
     `npm run logs -- watcher -n 1000` shows its end. The last `[watcher] starting` line is the one
     that counts. Otherwise the line is in the output of whatever started the watcher.
   - The line above is the file as it was tracked. `workspaces all` with nothing left out is what a
     starter config from `npm run init` or the example gives, and also what a file gives that was
     edited to serve every workspace: read the file to tell them apart. What the line does not
     show, such as whether the watcher opens and merges pull requests, is only in the file.
   - A watcher that has run since before the pull still runs on its old settings while its file is
     gone. So look for the file as well: `watcher.config.json` in the checkout, or the path
     `agentfactory.json` gives for the watcher.
4. **Bring the settings back**, by what is found:
   - **`watcher.config.keep.json` is there.** It holds the settings this machine had. The steps
     this guide gave before ended with a move that PowerShell refuses when the pull has failed. If
     `watcher.config.json` was not edited since, run
     `cp watcher.config.keep.json watcher.config.json`, then `rm watcher.config.keep.json`.
   - **No `watcher.config.json`, or a starter in its place,** on a machine that ran on the file as
     it was tracked: the restore command above.
   - A file that was edited on the machine was not removed by a pull, because that pull refuses.
     It is lost only by switching to an older commit, as the next part says.
5. **Was `npm run init` run after the first pull?** Then read `agentfactory.json`. At the commit
   that removed the file, `npm run init` wrote the watcher as `"enabled": false` where
   `agentfactory.json` had not named it, and turned the dispatcher and the reviewer on wherever an
   agent CLI was found, also where they had been off. As before that commit, it also wrote the
   board as on and every `config` path as the file name in the checkout. Set each of these back to
   what this machine runs: `services.watcher.enabled` to `true` where it ran a watcher, the
   dispatcher and the reviewer, `services.web.enabled`, and a `config` path that pointed elsewhere.
   Remove a starter `dispatcher.config.json` or `reviewer.config.json` that was written for a
   supervisor that stays off.
6. `npm run build`, then stop and start the way this machine starts its stack, and read the
   watcher's start line. For a stack the CLI started that is `npm run stop` and then `npm start` or
   `npm run af -- start`; a restart is not enough here, because it starts only what was running. A
   watcher that was started another way is stopped and started there, not through the CLI as well:
   that would leave two watchers running.

#### Switching the checkout to a commit from before the file was removed

Git treats an ignored file as one it may write over. Switching the checkout to any commit or branch
from before the removal writes the old tracked file over this machine's `watcher.config.json`, and
switching back deletes it. Git gives no message and keeps no copy. An older feature branch,
`gh pr checkout`, `git bisect` and a rollback to an older commit all do this. While the checkout is
on the old commit, a watcher that is restarted runs on the repo's old settings. Back on `main` it
has no file at all.

Three ways out:

- **Look at an old commit in a worktree of its own.** `git worktree add ../af-old <commit>` checks
  it out in another folder and leaves this checkout's files alone. This is the way for a bisect and
  for reading an old branch.
- **Keep the file outside the checkout.** `agentfactory.json` takes a path for each supervisor's
  config:

  ```json
  "watcher": { "enabled": true, "config": "../af-config/watcher.config.json" }
  ```

  A relative `db` in a supervisor config is read from the folder the config is in, so give `db` as
  a full path when the file moves; `npm run doctor` warns when a supervisor config points at another
  database than the board. On an old commit the tracked file then shows up in the checkout again,
  but nothing started through `npm start` or `npm run af` reads it, and `npm run init` leaves a
  file at such a path alone. `npm run supervisors` always
  reads the file in the checkout, and `npm run watcher` takes the path as its argument. This is the
  way for a machine that has to run an older commit. Do not run `npm run init` on that older
  commit: there it writes the path back to the file name in the checkout. A commit from before
  `agentfactory.json` was read knows no such path at all.
- **Make git refuse.** `git checkout --no-overwrite-ignore <commit or branch>` and
  `git switch --no-overwrite-ignore <branch>` stop with `The following untracked working tree files
  would be overwritten by checkout: watcher.config.json` and change nothing. `git bisect` has no
  such switch. To go on, copy the file to a place outside the checkout, switch, and copy it back
  after returning.

A file that was lost this way has no copy in git. Write it again from the restore command above or
from the example.

## Version and compatibility

The version says which build runs. It does not decide whether two parts may work together: that is
the list of wire capabilities a supervisor and the board exchange when the supervisor starts, and
the protocol number a worker gets with its task. A supervisor on another version than the board is
shown and logged, never refused.

## Cutting a release

1. Merge what the release holds to `main`, with the checks green.
2. Tag the commit with an annotated tag whose message is the title, and push the tag. A tag is never
   moved or force-pushed.

   ```shell
   git switch main
   git pull
   git tag -a v0.2.0 -m "AgentFactory v0.2.0"
   git push origin v0.2.0
   ```

3. On every machine that runs AgentFactory: `git pull --tags`, `npm run build`, then restart the
   board, the supervisors and any open MCP session. Build even when the tagged commit was already
   built: the stamp is written by the build.
4. Check the foot of the board: it shows the version that was tagged. `-dirty` after it means the
   checkout on that machine has uncommitted changes to tracked files.

A build from a commit after the tag is not a release: its version says how far from the tag it is.
