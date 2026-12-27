# Architecture

C4 views of AgentFactory, from the outside in: the system and the people and services around it (L1), the processes it runs (L2), the components inside `core` (L3), and one code task's path from intent to merged PR (dynamic view). `CLAUDE.md` has the detail behind every box.

Keep these diagrams current: a PR that adds, removes or renames a container, supervisor or external integration updates this file in the same PR.

Notation, in every flowchart: people are rounded, in-scope systems, containers and components are blue, data stores are cylinders, external systems are grey, and a dashed frame is a boundary. Brackets hold the technology or source path.

## L1: System context

The operator works only on the board. Agents run outside AgentFactory as child processes and come back in over MCP. The git host is touched by agents (they push branches) and by AgentFactory (it opens and merges PRs and imports Azure DevOps work items). The intake provider and the chat webhook are optional.

```mermaid
flowchart TB
  op(["<b>Operator</b><br/>[Person]<br/>Single user who owns the board"])
  af["<b>AgentFactory</b><br/>[Software System]<br/>Task board, lifecycle rules<br/>and agent supervisors"]
  agents["<b>Coding agent CLIs</b><br/>[External System]<br/>claude -p · codex · agy"]
  git["<b>Git host</b><br/>[External System]<br/>GitHub or Azure DevOps"]
  hook["<b>Chat webhook</b><br/>[External System]<br/>Slack-compatible"]
  jev["<b>Intake provider</b><br/>[External System]<br/>jev scoring API"]

  op -->|"Plans, reviews, approves<br/>[browser · HTTP + SSE]"| af
  af -->|"Spawns one session per task<br/>[child process]"| agents
  agents -->|"Claims, reports, submits<br/>[MCP stdio · OTLP]"| af
  agents -->|"Pushes feature branches<br/>[git]"| git
  af -->|"Opens and merges PRs,<br/>imports work items<br/>[REST]"| git
  af -->|"Scores tasks<br/>[HTTPS]"| jev
  af -->|"Needs-you alerts<br/>[HTTP POST]"| hook
  hook -->|"Pings"| op

  classDef person fill:#08427b,stroke:#052e56,color:#fff
  classDef system fill:#1168bd,stroke:#0b4884,color:#fff
  classDef external fill:#8a8a8a,stroke:#6b6b6b,color:#fff
  class op person
  class af system
  class agents,git,hook,jev external
```

## L2: Containers

Board mode is shown: the web server is the only process that opens the SQLite file, and the MCP server and all four supervisors reach the data through its authenticated agent API, so they can run on any machine. In db mode (each supervisor config sets `db` instead of `board`, see `core/src/boardConfig.ts`) they open the same SQLite file directly instead. The `af` CLI (`packages/cli`) supervises the board and supervisors through one `af up` launcher (foreground via `af up`, detached in the background via `af start`, including parts restarted or started by name via `af restart <part>`) — not MCP sessions — and is not drawn, and neither is the webhook pinging the operator (see L1).

```mermaid
flowchart LR
  op(["<b>Operator</b><br/>[Person]"])
  agents["<b>Agent CLIs</b><br/>[External System]<br/>claude · codex · agy"]
  git["<b>Git host</b><br/>[External System]"]
  hook["<b>Chat webhook</b><br/>[External System]"]
  jev["<b>Intake provider</b><br/>[External System]"]

  subgraph af["AgentFactory"]
    ui["<b>Board UI</b><br/>[React · Vite SPA]<br/>Board, Needs you, reviews"]
    web["<b>Web server</b><br/>[Node · Hono · :8787]<br/>REST + SSE, agent API,<br/>OTLP receiver, notifier"]
    mcp["<b>MCP server</b><br/>[Node · stdio]<br/>Board tools for one session"]
    db[("<b>Board DB</b><br/>[SQLite · WAL]")]
    disp["<b>Dispatcher</b><br/>[Node supervisor]<br/>Claims queued tasks"]
    rev["<b>Reviewer</b><br/>[Node supervisor]<br/>AI review + change viz"]
    watch["<b>Watcher</b><br/>[Node supervisor]<br/>PRs, CI, merge, ADO import"]
    intake["<b>Intake</b><br/>[Node supervisor]<br/>Readiness, complexity, risk"]
  end

  op -->|"uses<br/>[browser]"| ui
  ui -->|"JSON · SSE"| web
  web -->|"core ops<br/>[node:sqlite]"| db
  mcp & disp & rev & watch & intake -->|"agent API<br/>[HTTP + token]"| web
  agents -->|"calls<br/>[MCP stdio]"| mcp
  disp -->|"spawns workers"| agents
  rev -->|"spawns review sessions"| agents
  agents -->|"pushes the task branch<br/>[git]"| git
  watch -->|"opens, merges PRs,<br/>imports work items<br/>[REST]"| git
  intake -->|"scores<br/>[HTTPS]"| jev
  web -->|"alerts<br/>[POST]"| hook

  classDef person fill:#08427b,stroke:#052e56,color:#fff
  classDef container fill:#438dd5,stroke:#2e6295,color:#fff
  classDef external fill:#8a8a8a,stroke:#6b6b6b,color:#fff
  class op person
  class ui,web,mcp,db,disp,rev,watch,intake container
  class agents,git,hook,jev external
  style af fill:none,stroke:#888,stroke-dasharray:6 4
```

## L3: Components of `core`

`core` is the only package that touches the database. Every caller reaches the same operations: the web server calls the local core, and processes in board mode use the HTTP core, which has the same interface but sends each call to the web server, which runs the operation on its own local core. In db mode the MCP server and supervisors call `createCore` directly.

```mermaid
flowchart TB
  web["<b>Web server</b><br/>[Container]<br/>server/routes/*"]
  remote["<b>MCP server · supervisors</b><br/>[Containers, board mode]"]

  subgraph core["@agentfactory/core [Container: TypeScript library]"]
    local["<b>Local core</b><br/>[createCore · openCore, index.ts]<br/>binds every op to one DB handle"]
    http["<b>HTTP core</b><br/>[createHttpCore, httpCore.ts]<br/>same interface, over HTTP"]
    ops["<b>Operations</b><br/>[src/ops/*, one file per op]<br/>claimNextTask, submitResult,<br/>reviewApprove, addComment …"]
    trans["<b>Transition table</b><br/>[transitions.ts]<br/>(from, to, by) → allowed"]
    pol["<b>Policy rules</b><br/>[intake.ts · autoApprove.ts · aiReview.ts]<br/>queue gate, auto-approve,<br/>review verdict parsing"]
    repo["<b>Repositories</b><br/>[src/repo/*]<br/>raw SQL per table"]
    githelp["<b>Git helpers</b><br/>[git.ts · gitAuth.ts · remote.ts]<br/>diffs, ls-remote, PAT header"]
  end

  db[("<b>Board DB</b><br/>[SQLite · WAL]")]
  repos["<b>Workspace repos</b><br/>[git on disk]<br/>clones and .worktrees"]

  web -->|"calls ops"| local
  remote -->|"board mode"| http
  http -->|"agent API<br/>[HTTP]"| web
  local -->|"dispatches"| ops
  ops -->|"assertTransition"| trans
  ops -->|"applies"| pol
  ops -->|"reads, writes"| repo
  ops -->|"diffs, refreshes heads"| githelp
  repo -->|"SQL<br/>[node:sqlite]"| db
  githelp -->|"git CLI"| repos

  classDef container fill:#438dd5,stroke:#2e6295,color:#fff
  classDef component fill:#85bbf0,stroke:#5d82a8,color:#000
  classDef external fill:#8a8a8a,stroke:#6b6b6b,color:#fff
  class web,remote,db container
  class local,http,ops,trans,pol,repo,githelp component
  class repos external
  style core fill:none,stroke:#888,stroke-dasharray:6 4
```

Rules that follow from this shape:

- A new status edge goes in the `TRANSITIONS` table in `transitions.ts` first; ops call `assertTransition`.
- A schema change appends a new `MIGRATION_N_SQL` in `schema.ts` and its entry in `migrate.ts`; never edit an existing migration. Only `openCore` migrates, so the board machine owns the schema.
- A new mutable table whose changes should refresh the UI is folded into `getVersion()` (`version.ts`).

## Dynamic view: one code task

The default path of a code task. Step 2 happens only in a workspace that has Task Intelligence switched on. It is off by default: nothing is scored then, and step 3 queues the task without a gate. With it on, step 3 goes through the queue gate, which refuses a task the assessment flagged. Steps 4 to 6 repeat when the spec review asks for changes, and steps 8 to 11 repeat when the implementation review does.

```mermaid
sequenceDiagram
  autonumber
  actor Op as Operator
  participant B as Board (web + DB)
  participant I as Intake
  participant D as Dispatcher
  participant A as Agent session (CLI + MCP)
  participant R as Reviewer
  participant W as Watcher
  participant G as Git host

  Note over Op,G: Intake
  Op->>B: Create task (backlog, spec stage)
  opt Task Intelligence is on for the workspace
    I->>B: Record intake/v1 (readiness, complexity, risk)
  end
  Op->>B: Queue it → queued
  Note over Op,G: Spec
  D->>B: Claim next task → in_progress
  D->>A: Spawn a session in the workspace repo (no branch, no worktree)
  A->>B: submit_result with spec + acceptance criteria → in_review
  R->>B: ai-review/v1 with no error finding advances to implementation → queued
  Note over Op,G: Implementation
  D->>B: Claim again and spawn a worker → in_progress
  A->>G: Work in the task worktree, push the feature branch
  A->>B: submit_result with the pushed head SHA → in_review
  R->>B: ai-review/v1 + change visualization
  Note over Op,G: Delivery
  Op->>B: Approve the submission at its head SHA → delivering
  W->>G: Open PR, merge when checks pass on the approved head
  W->>B: PR merged → done
```

Paths not drawn:

- **Approval binds a revision.** Step 12 names `{ submissionId, headSha }`. The web route refreshes the head with `git ls-remote` first, and core refuses a superseded submission or a moved head.
- **Delivery can bounce back.** Failed CI or a PR closed unmerged sends the task back to `queued` with a `failure/v1` note; each delivery gets two repairs before it waits for a restart.
- **Opt-in shortcuts.** Both need Task Intelligence. Skip-spec moves a task rated simple straight to implementation after step 2. Auto-approve, switched on per workspace, can replace step 12 when the AI review is clean and current and the task's risk and complexity ratings are at or under the configured ceilings (both default to medium, the highest allowed).
- **Agents can ask.** An agent that needs a human choice blocks with a decision; answering it on the Needs you view records binding feedback and re-queues the task.
