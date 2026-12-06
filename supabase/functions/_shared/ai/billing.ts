import type { Database } from './flags.ts';
import { cost, providerFor } from './model.ts';
import type { ModelConfig, ModelResult } from './model.ts';

// Every provider attempt reserves from the same per-account and global budgets.
// Only operational metadata goes into the ledger, including on an invalid response.
export function createBilling(
  db: Database, actor: string, meal: string | null, skill: string, config: ModelConfig,
  version: {promptVersion: string; schemaVersion: string}, estimated: number,
) {
  const started = Date.now();
  const metadata = (status: string, fallbackReason: string | null) => ({
    skill, promptVersion: version.promptVersion, schemaVersion: version.schemaVersion, model: config.model,
    tokensIn: 0, tokensOut: 0, latencyMs: Date.now() - started, status, cacheHit: status === 'cache_hit', fallbackReason,
  });
  return {
    configured: !!(providerFor(config) && config.key && config.model && Number.isSafeInteger(estimated) && estimated >= 0 &&
      Number.isSafeInteger(config.dailyCap) && config.dailyCap > 0 && Number.isSafeInteger(config.monthlyCap) && config.monthlyCap > 0),
    async log(status: 'fallback' | 'cache_hit', reason: string | null) {
      try {
        await db.rpc('ai_log', {actor, meal, metadata: metadata(status, reason)});
      } catch { /* Analytics is best effort. */ }
    },
    async reserve() {
      const request_id = crypto.randomUUID();
      try {
        const {data, error} = await db.rpc('ai_budget_reserve', {
          actor, meal, request_id, skill, estimated, daily_cap: config.dailyCap, monthly_cap: config.monthlyCap,
        });
        if (!error && data === true) return request_id;
      } catch { /* Fail closed on an uncertain reservation. */ }
      return null;
    },
    async finish(request_id: string, response: ModelResult, status: 'success' | 'fallback', reason: string | null) {
      const actual = response.tokensIn !== undefined && response.tokensOut !== undefined
        ? cost(config, response.tokensIn, response.tokensOut) : estimated;
      try {
        const {data, error} = await db.rpc('ai_budget_finish', {
          actor, request_id, actual,
          metadata: {...metadata(status, reason), tokensIn: response.tokensIn ?? 0, tokensOut: response.tokensOut ?? 0},
        });
        return !error && data === true;
      } catch { /* Unreconciled reservations continue to count against both caps. */ }
      return false;
    },
  };
}
