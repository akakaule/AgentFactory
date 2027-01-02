import type { Core } from '@agentfactory/core';

/** T or a promise of T — a sync core and the networked HttpCore both satisfy the slice (#45);
 *  the watcher awaits every call. */
type Awaitable<T> = T | Promise<T>;
type AwaitableSlice<T, K extends keyof T> = {
  [P in K]: T[P] extends (...a: infer A) => infer R ? (...a: A) => Awaitable<Awaited<R>> : T[P];
};

/** The slice of core the watcher drives — reads, heartbeat, delivery ops, the workspace PAT, and
 *  the ADO work-item import (importTask). */
export type WatcherCore = AwaitableSlice<
  Core,
  | 'listWorkspaces' | 'listTasks' | 'getTask'
  | 'recordSupervisorHeartbeat' | 'getWorkspacePat'
  | 'beginDelivery' | 'recordDeliveryCheck' | 'recordDeliveryCheckFailure' | 'completeDelivery' | 'failDelivery' | 'beginPostMergeRead' | 'issueRevisionReadTicket'
  | 'importTask'
  | 'listEarlyPrWork' | 'reserveEarlyPr' | 'recordEarlyPr' | 'issueSubmissionCheckTicket' | 'recordSubmissionChecks'
>;

/** A JSON HTTP response as the providers consume it (headers lower-cased). */
export interface FetchResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}
/** GET by default. Writes: POST (open a PR; WIQL/batch reads), PATCH (a PR body, a JSON-patch
 *  work-item update) and PUT (merge a PR). A `body` is JSON unless the caller sets its own
 *  content-type header. */
export type FetchJson = (
  url: string,
  init: { headers: Record<string, string>; method?: 'GET' | 'POST' | 'PATCH' | 'PUT'; body?: string },
) => Promise<FetchResponse>;

/**
 * Everything the watcher touches outside its own logic, injected for tests —
 * the dispatcher's DispatcherDeps pattern, minus all spawn/session machinery.
 */
export interface WatcherDeps {
  core: WatcherCore;
  /** The machine this supervisor runs on, shown on the board. Default: resolveHost() (AGENTFACTORY_HOST, else the OS hostname). */
  host?: string | null | undefined;
  /** The version of this supervisor's build, reported on the heartbeat. Default: core's buildVersion(). */
  version?: string | undefined;
  fetchJson: FetchJson;
  /** Origin-URL resolver (core's resolveOriginUrl in production; a fake in tests). */
  resolveOrigin: (repoPath: string) => string | null;
  env: Record<string, string | undefined>;
  /** Runs a token command (config github.tokenCommands) without a shell and returns its stdout. */
  runCommand?: (argv: string[]) => Promise<string>;
  now: () => number;
  console: Pick<Console, 'log' | 'warn' | 'error'>;
}
