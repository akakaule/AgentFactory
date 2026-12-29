import type { PriceTable } from './types.js';

/**
 * Public list prices ($ per 1M tokens) shipped for local-usage display.
 * Standard prices for short requests; long ones cost more at OpenAI (above 272,000 input tokens)
 * and with claude-haiku-5-5 (above 100,000), and the day files do not know the length of a request;
 * faster modes and searches are not in it. So the shown cost is rather too low than too high there.
 *
 * Sources checked 2026-12-29:
 * - https://platform.claude.com/docs/en/about-claude/pricing
 * - https://developers.openai.com/api/docs/pricing
 * - https://ai.google.dev/gemini-api/docs/pricing
 */
export const PUBLIC_LIST_PRICE_SOURCES = [
  'https://platform.claude.com/docs/en/about-claude/pricing',
  'https://developers.openai.com/api/docs/pricing',
  'https://ai.google.dev/gemini-api/docs/pricing',
] as const;

export const PUBLIC_LIST_PRICES: PriceTable = {
  asOf: '2026-12-29',
  models: {
    'claude-fable-5-2': { input: 8, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16, output: 40 },
    'claude-fable-5-1': { input: 10, cacheRead: 0.25, cacheWrite5m: 12.5, cacheWrite1h: 20, output: 50 },
    'claude-opus-5-6': { input: 4, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8, output: 20 },
    'claude-opus-5-5': { input: 4, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8, output: 20 },
    'claude-opus-5': { input: 5, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10, output: 25 },
    'claude-sonnet-5-6': { input: 2, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4, output: 10 },
    'claude-sonnet-5-5': { input: 2, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4, output: 10 },
    'claude-sonnet-5': { input: 2, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 4, output: 10 },
    'claude-haiku-5-5': { input: 0.1, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.2, output: 0.5 },
    'claude-haiku-4-5': { input: 1, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2, output: 5 },
    'gpt-6.3-astra': { input: 8, cacheRead: 0.4, cacheWrite5m: 10, output: 40 },
    'gpt-6.2-astra': { input: 8, cacheRead: 0.4, cacheWrite5m: 10, output: 40 },
    'gpt-6-astra': { input: 10, cacheRead: 1, cacheWrite5m: 12.5, output: 50 },
    'gemini-4-neon': { input: 3, cacheRead: 0.15, output: 15 },
    'gemini-4-carbon': { input: 4, cacheRead: 0.2, output: 20 },
    'gemini-4-hydrogen': { input: 1.5, cacheRead: 0.075, output: 7.5 },
  },
};
