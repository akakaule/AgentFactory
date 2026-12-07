import type { IntakeConfig } from './config.js';
import { FixtureTaskIntakeDecisionProvider, type TaskIntakeDecisionProvider } from './provider.js';
import { JevTaskIntakeDecisionProvider } from './providers/jev.js';

export type IntakeProviderConfig = NonNullable<IntakeConfig['provider']>;

export const DEFAULT_JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';

/**
 * Instantiate the configured intake decision provider. Honors `provider.sendWorkspacePolicy`
 * as a local gate in addition to the board's live `intakeRuntimeSettings().sendWorkspacePolicy`.
 */
export function createIntakeProvider(
  providerConfig: IntakeProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch,
): TaskIntakeDecisionProvider {
  if (providerConfig.name === 'fixture') {
    return new FixtureTaskIntakeDecisionProvider((providerConfig.fixtures ?? {}) as Record<string, never>);
  }
  return new JevTaskIntakeDecisionProvider({
    endpoint: providerConfig.endpoint ?? DEFAULT_JEV_ENDPOINT,
    apiKey: env[providerConfig.apiKeyEnv]?.trim() ?? '',
    model: providerConfig.model,
    sendWorkspacePolicy: providerConfig.sendWorkspacePolicy,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}
