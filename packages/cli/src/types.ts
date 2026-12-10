export const SUPERVISOR_NAMES = ['dispatcher', 'reviewer', 'watcher', 'intake'] as const;
export type SupervisorName = (typeof SUPERVISOR_NAMES)[number];

export const SERVICE_NAMES = ['web', ...SUPERVISOR_NAMES] as const;
export type ServiceName = (typeof SERVICE_NAMES)[number];

/** Extra internal process name used only when running web in --dev mode (Vite client). */
export const ALL_MANAGED_NAMES = ['web', 'web-client', ...SUPERVISOR_NAMES] as const;
export type ManagedProcessName = (typeof ALL_MANAGED_NAMES)[number];

export type AuthMode = 'none' | 'token';
export type RunMode = 'dist' | 'dev';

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

export interface ManagedProcessState {
  name: ManagedProcessName;
  pid: number;
  mode: RunMode;
  startedAt: string;
  logFile: string;
  port?: number | undefined;
  configPath?: string | undefined;
  foreground?: boolean | undefined;
}

export interface RuntimeState {
  version: 1;
  processes: Partial<Record<ManagedProcessName, ManagedProcessState>>;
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
