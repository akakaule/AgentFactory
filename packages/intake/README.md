# Intake supervisor

The optional intake supervisor polls opted-in code tasks, asks the configured provider for the
versioned intake decisions, and publishes only validated `intake/v1` activity markers. It is safe
to leave the process stopped or configure `mode: "off"`; no provider request is made unless the
board settings explicitly opt a workspace into advisory mode.

Configuration uses exactly one of `db` or `board`:

```json
{
  "db": "./agentfactory.db",
  "pollSeconds": 30,
  "provider": {
    "name": "fixture"
  }
}
```

For Jev, use a pinned model and an environment variable name for the API key. The key and provider
response bodies are never written to the board or production logs. Advisory mode currently shares
the board's plain service-token capability; stronger assessment-writer authorization is required
before any enforcement proposal.

Example Jev configuration:

```json
{
  "board": { "url": "http://127.0.0.1:3000", "tokenEnv": "AGENTFACTORY_INTAKE_TOKEN" },
  "provider": {
    "name": "jev",
    "endpoint": "https://api.typesafe.ai/v1/systemone",
    "apiKeyEnv": "TYPESAFE_API_KEY",
    "model": "jev-1.13.0"
  }
}
```

The adapter was checked against https://docs.typesafe.ai/api.md and
https://docs.typesafe.ai/models.md on 2026-09-20. Questions use typed `noul`/`choice`
objects; readiness reads the returned `noul` number. A controlled synthetic request
to the real endpoint succeeded with `jev-1.13.0`, all five decisions, and reported
usage (569 input / 158 output tokens), and passed core assessment validation.

The board applies migration 26, which widens the heartbeat kind check to include
`intake` and preserves existing heartbeat rows. Start the board and verify an authenticated
`GET /api/agent/whoami` before starting intake in board mode.

Configure `intake.config.json` in the repository root (ignored by Git). Store the
provider key and board service token in the environment named by `apiKeyEnv` and
`board.tokenEnv`, then run `npm run intake -- intake.config.json`. On Windows,
existing terminals do not automatically receive newly saved user environment variables;
open a new terminal or load them explicitly into the launching process.

Use the board's Task Intelligence settings to select Advisory mode and explicitly
opt in workspaces. Workspace policy text is sent only when the live setting permits it.

**Pending hold** holds queued implementation tasks (and queued spec tasks when `skipSpec` is on)
for up to `maxHoldMinutes` until a current assessment arrives, then fails open. Held task IDs are
computed in JS and excluded from claim SQL (no separate table or migration), and a forged
assessment can only release the hold early, matching unheld behavior.

**Queue gate** (`queueGate`) applies only to human `backlog → queued` / `cancelled → queued` moves
and `importTask`, never to claims, delivery bounces, claim releases, or `done → queued`. An older
stored `intake_settings` document without `queueGate` defaults to `block`; switch it to
`acknowledge` to keep advisory queueing.

**Skip spec for simple tasks** (Task Intelligence settings, off by default) is the one routing
decision intake makes. With it on, a queued spec-stage task in an opted-in workspace waits (at most
`maxHoldMinutes`) for its assessment; when it comes back at or under the configured thresholds
(default: complexity trivial or small, risk low, readiness ≥ 80%), core moves the task straight to
implementation with a `Task Intelligence: simple task (…)` note, and the worker writes the
acceptance criteria (protocol v9). No supervisor change is involved: the move happens inside
`recordIntakeAssessment`.
