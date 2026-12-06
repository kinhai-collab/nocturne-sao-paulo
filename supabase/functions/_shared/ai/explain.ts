import type { SkillContext } from './registry.ts';
import type { RankedOption } from './ranking.ts';
import { applyRewrites, buildModelInput, inputLimit } from './guardrails.ts';
import { cacheKey, canonicalJson, cost, outputLimit, providerFor, readConfig } from './model.ts';
import type { Environment } from './model.ts';
import { promptVersion, schemaVersion } from './prompts/recommend_explain.v1.ts';

export interface Dependencies {
  env?: Environment;
  fetch?: typeof fetch;
}
declare const Deno: { env: { get(name: string): string | undefined } };
interface Metadata {
  skill: string;
  promptVersion: string;
  schemaVersion: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  latencyMs: number;
  status: string;
  cacheHit: boolean;
  fallbackReason: string | null;
}
export async function explain(context: SkillContext, ranked: RankedOption[]) {
  const { db, actor, meal, state, location, matcherSummary, guards, deps } = context;
  const templates = ranked.map((option) => option.card);
  const rules = { options: templates, mode: 'rules' as const };
  const config = readConfig(deps.env || ((key) => Deno.env.get(key)));
  const provider = providerFor(config);
  const estimated = cost(config, inputLimit, outputLimit);
  const started = Date.now();
  const metadata = (status: string, reason: string | null): Metadata => ({
    skill: 'ai-recommend',
    promptVersion,
    schemaVersion,
    model: config.model,
    tokensIn: 0,
    tokensOut: 0,
    latencyMs: Date.now() - started,
    status,
    cacheHit: status === 'cache_hit',
    fallbackReason: reason,
  });
  async function log(status: string, reason: string | null) {
    try {
      await db.rpc('ai_log', { actor, meal, metadata: metadata(status, reason) });
    } catch { /* metadata is best effort */ }
  }
  const gate = {
    capability: state.flags.ai_recommend,
    explanations: state.flags.ai_explanations,
    consent: state.consent === 'granted',
    configured: !!(provider && config.key && config.model &&
      Number.isSafeInteger(estimated) && estimated >= 0 && Number.isSafeInteger(config.dailyCap) &&
      config.dailyCap > 0 &&
      Number.isSafeInteger(config.monthlyCap) && config.monthlyCap > 0),
    count: templates.length,
  };
  for (const check of guards.pre) {
    const reason = check(gate);
    if (reason) {
      await log('fallback', reason);
      return rules;
    }
  }
  const input = buildModelInput(ranked, location, matcherSummary);
  if (!input || !provider) {
    await log('fallback', 'input_guard');
    return rules;
  }
  const encoded = canonicalJson(input);
  if (encoded.includes(config.key)) {
    await log('fallback', 'input_guard');
    return rules;
  }
  const hash = await cacheKey(config.model, input);
  try {
    const { data, error } = await db.rpc('ai_cache_get', { actor, input_hash: hash });
    if (!error && data) {
      const options = applyRewrites(data, input, templates, guards);
      if (options.every((p) => p.aiWritten)) {
        await log('cache_hit', null);
        return { options, mode: 'ai' as const };
      }
    }
  } catch { /* An unavailable cache is a miss. The reservation is still mandatory. */ }
  for (let attempt = 0; attempt < 2; attempt++) {
    const request_id = crypto.randomUUID();
    let reserved = false;
    try {
      const { data, error } = await db.rpc('ai_budget_reserve', {
        actor,
        meal,
        request_id,
        skill: 'ai-recommend',
        estimated,
        daily_cap: config.dailyCap,
        monthly_cap: config.monthlyCap,
      });
      reserved = !error && data === true;
    } catch { /* Fail closed when the reservation result is uncertain. */ }
    if (!reserved) {
      await log('fallback', 'reservation_denied');
      return rules;
    }

    // Every physical attempt consumes an account call and its own reservation.
    // A timeout or missing usage is billed at the full estimate.
    const response = await provider.generate(config, encoded, deps.fetch || fetch);
    const options = applyRewrites(response.payload, input, templates, guards);
    const accepted = options.filter((p) => p.aiWritten).length;
    const reason = response.error ||
      (!accepted ? 'invalid_response' : accepted < options.length ? 'partial_response' : null);
    const actual = response.tokensIn !== undefined && response.tokensOut !== undefined
      ? cost(config, response.tokensIn, response.tokensOut)
      : estimated;
    try {
      await db.rpc('ai_budget_finish', {
        actor,
        request_id,
        actual,
        metadata: {
          ...metadata(accepted ? 'success' : 'fallback', reason),
          tokensIn: response.tokensIn ?? 0,
          tokensOut: response.tokensOut ?? 0,
        },
      });
    } catch { /* An unreconciled reservation continues to count against both caps. */ }
    if (accepted) {
      if (accepted === options.length) {
        // Cache only the exact validated public fields. Provider envelopes and
        // discarded model content must never enter storage.
        const payload = {
          options: options.map(({ name, why, tradeoffs, citations }) => ({
            name,
            why,
            tradeoffs,
            citations,
          })),
        };
        try {
          await db.rpc('ai_cache_put', { actor, input_hash: hash, payload });
        } catch { /* optional cache */ }
      }
      return { options, mode: 'ai' as const };
    }
    if (!response.retryable) break;
  }
  return rules;
}
