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
- **`-dirty` means the build is not exactly that commit.** Only files git tracks count: the local
  config files it ignores do not. `watcher.config.json` is tracked, so a machine that edits it
  builds as `-dirty`.
- **Only a tag of the exact form `vX.Y.Z` is a release tag.** Any other tag is passed over, also one
  that begins like a release tag (`v0.2.0rc1`, `v0.2.0-rc.1`, `v0.1.0.1`), and the nearest release
  tag behind it is used.
- **No release tag is reachable** before the first one is cut, and in a shallow clone that did not
  fetch it (`git fetch --unshallow --tags`, then build again).
- **The checkout must be the source tree's own.** A source tree without git history that lies inside
  another repository does not take that repository's version.

Nothing here can fail a build or stop a process from starting.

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
  changed and is not a version of the software.
- **The supervisors.** Each logs its version when it starts and sends it with every heartbeat. A
  supervisor that talks to a board over HTTP gets the board's version in the startup handshake and
  warns when the two differ.
- **The MCP server.** It tells an agent host its version when the host connects.
- **The CLI.** `npm run af -- --version` prints it. `npm run status` shows the build the board runs
  and the one each supervisor last reported, or "build not reported" for a running one that sent none.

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
