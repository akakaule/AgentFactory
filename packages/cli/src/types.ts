export const SUPERVISOR_NAMES = ['dispatcher', 'reviewer', 'watcher', 'intake'] as const;
export type SupervisorName = (typeof SUPERVISOR_NAMES)[number];

export const SERVICE_NAMES = ['web', ...SUPERVISOR_NAMES] as const;
export type ServiceName = (typeof SERVICE_NAMES)[number];

/** Extra internal process name used only when running web in --dev mode (Vite client). */
export const ALL_MANAGED_NAMES = ['web', 'web-client', ...SUPERVISOR_NAMES] as const;
export type ManagedProcessName = (typeof ALL_MANAGED_NAMES)[number];

/** Log files under `.agentfactory/logs/`: the background launcher plus every managed part. */
export const LOG_TARGETS = ['launcher', ...ALL_MANAGED_NAMES] as const;
export type LogTarget = (typeof LOG_TARGETS)[number];

export type AuthMode = 'none' | 'token';
export type RunMode = 'dist' | 'dev';
export type ProcessStatus = 'running' | 'restarting' | 'given_up' | 'stopping';

export interface ServiceEntryConfig {
  enabled: boolean;
  config?: string | undefined;
}

export interface AgentFactoryManifest {
  version: 1;
  db: string;
  port: number;
  authMode: AuthMode;
  dev: boolean;
  services: {
    web: { enabled: boolean };
    dispatcher: ServiceEntryConfig;
    reviewer: ServiceEntryConfig;
    watcher: ServiceEntryConfig;
    intake: ServiceEntryConfig;
  };
}

/** A process this checkout started. */
export interface RecordedProcess {
  pid: number;
  /** When `af` wrote the entry. */
  startedAt: string;
  /** The start time the operating system reports for it. With the id it names one process. */
  osStart?: string | undefined;
}

/** The `af up` that holds the parts it started. */
export interface LauncherState extends RecordedProcess {
  name: 'af up';
  background?: boolean | undefined;
  ready?: boolean | undefined;
  logFile?: string | undefined;
  requests?: boolean | undefined;
  stopping?: boolean | undefined;
  mode?: RunMode | undefined;
  port?: number | undefined;
  dbPath?: string | undefined;
  authMode?: AuthMode | undefined;
}

/** One named `af restart <part>` handed to the living `af up` through the state file. */
export interface RestartRequest {
  id: string;
  launcher: RecordedProcess;
  services: ServiceName[];
  status: 'pending' | 'running' | 'done' | 'failed';
  error?: string | undefined;
  failedPart?: ManagedProcessName | undefined;
}

export interface ManagedProcessState extends RecordedProcess {
  name: ManagedProcessName;
  mode: RunMode;
  logFile: string;
  port?: number | undefined;
  configPath?: string | undefined;
  foreground?: boolean | undefined;
  status?: ProcessStatus | undefined;
  restarts?: number | undefined;
  lastExit?: string | undefined;
  nextRestartAt?: string | undefined;
}

export interface RuntimeState {
  version: 1;
  launcher?: LauncherState | undefined;
  processes: Partial<Record<ManagedProcessName, ManagedProcessState>>;
  request?: RestartRequest | undefined;
}

export type CheckSeverity = 'ok' | 'warn' | 'fail';

export interface DoctorCheck {
  id: string;
  label: string;
  status: CheckSeverity;
  detail: string;
  hint?: string | undefined;
}

export interface ServiceSelectionOptions {
  only?: ServiceName[] | undefined;
  skip?: ServiceName[] | undefined;
  port?: number | undefined;
  db?: string | undefined;
  authMode?: AuthMode | undefined;
  dev?: boolean | undefined;
  build?: boolean | undefined;
  noBuild?: boolean | undefined;
}

export function isServiceName(value: string): value is ServiceName {
  return (SERVICE_NAMES as readonly string[]).includes(value);
}

export function isSupervisorName(value: string): value is SupervisorName {
  return (SUPERVISOR_NAMES as readonly string[]).includes(value);
}
