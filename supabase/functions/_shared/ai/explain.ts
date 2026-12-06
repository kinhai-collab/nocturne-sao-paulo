import type { SkillContext } from './registry.ts';
import type { RankedOption } from './ranking.ts';
import { applyRewrites, buildModelInput, inputLimit, preflight } from './guardrails.ts';
import { cacheKey, canonicalJson, cost, outputLimit, providerFor, readConfig } from './model.ts';
import type { Environment } from './model.ts';
import { promptVersion, schemaVersion } from './prompts/recommend_explain.v1.ts';
import { createBilling } from './billing.ts';

export interface Dependencies {
  env?: Environment;
  fetch?: typeof fetch;
}
declare const Deno: { env: { get(name: string): string | undefined } };
export async function explain(context: SkillContext, ranked: RankedOption[]) {
  const { db, actor, meal, state, location, matcherSummary, guards, deps } = context;
  const templates = ranked.map((option) => option.card);
  const rules = { options: templates, mode: 'rules' as const };
  const config = readConfig(deps.env || ((key) => Deno.env.get(key)));
  const provider = providerFor(config);
  const estimated = cost(config, inputLimit, outputLimit);
  const billing = createBilling(db, actor, meal, 'ai-recommend', config, {promptVersion, schemaVersion}, estimated);
  const denial = preflight(guards, state, billing.configured, {skill: 'ai-recommend', count: templates.length});
  if (denial) {
    await billing.log('fallback', denial);
    return rules;
  }
  const input = buildModelInput(ranked, location, matcherSummary);
  if (!input || !provider) {
    await billing.log('fallback', 'input_guard');
    return rules;
  }
  const encoded = canonicalJson(input);
  if (encoded.includes(config.key)) {
    await billing.log('fallback', 'input_guard');
    return rules;
  }
  const hash = await cacheKey(config.model, input);
  try {
    const { data, error } = await db.rpc('ai_cache_get', { actor, input_hash: hash });
    if (!error && data) {
      const options = applyRewrites(data, input, templates, guards);
      if (options.every((p) => p.aiWritten)) {
        await billing.log('cache_hit', null);
        return { options, mode: 'ai' as const };
      }
    }
  } catch { /* An unavailable cache is a miss. The reservation is still mandatory. */ }
  for (let attempt = 0; attempt < 2; attempt++) {
    const request_id = await billing.reserve();
    if (!request_id) {
      await billing.log('fallback', 'reservation_denied');
      return rules;
    }

    // Every physical attempt consumes an account call and its own reservation.
    // A timeout or missing usage is billed at the full estimate.
    const response = await provider.generate(config, encoded, deps.fetch || fetch);
    const options = applyRewrites(response.payload, input, templates, guards);
    const accepted = options.filter((p) => p.aiWritten).length;
    const reason = response.error ||
      (!accepted ? 'invalid_response' : accepted < options.length ? 'partial_response' : null);
    await billing.finish(request_id, response, accepted ? 'success' : 'fallback', reason);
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
