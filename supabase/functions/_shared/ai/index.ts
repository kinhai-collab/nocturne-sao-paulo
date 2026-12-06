import { createProviders } from './context.ts';
import type { ContextProviders, Projection } from './context.ts';
import { createGuards } from './guardrails.ts';
import type { Guards } from './guardrails.ts';
import { readState } from './flags.ts';
import { draftBio } from './bio.ts';
import type { Database } from './flags.ts';
import type { Dependencies } from './explain.ts';
import { createSkills } from './registry.ts';
import type { SkillRegistry } from './registry.ts';
import { rank } from './ranking.ts';
import { recordCards, validMeal } from './signals.ts';

export { aiDiscovery } from './flags.ts';
export { markChosen, recordSignals } from './signals.ts';
export { createGuards, createProviders, createSkills };
export type { Signal } from './signals.ts';
type Input = { action: string; [key: string]: unknown };
interface Extensions extends Dependencies {
  verifiedSessionDigest?: string;
  skills?: SkillRegistry;
  providers?: ContextProviders;
  guards?: Guards;
}
const unavailable = { error: 'unavailable' };
const controls = new Set([
  'ai-consent-set',
  'ai-profile-get',
  'ai-profile-set',
  'ai-profile-remove',
  'ai-profile-clear',
]);

export async function aiAction(
  db: Database,
  actor: string,
  input: Input,
  deps: Extensions = {},
): Promise<Record<string, any>> {
  try {
    const owners = ['actor', 'account', 'owner', 'targetAccount', 'ownerAccount', 'accountId'];
    if (!actor || owners.some((key) => input[key] !== undefined && input[key] !== actor)) return unavailable;
    const state = await readState(db, actor);
    if (input.action === 'ai-bio-draft') {
      return {draft: state ? await draftBio(db, actor, state, deps, deps.guards || createGuards()) : null};
    }
    if (!state || !Object.values(state.flags).some(Boolean)) return unavailable;
    const action = input.action;
    if (controls.has(action)) {
      const enabled = action === 'ai-consent-set'
        ? state.flags.ai_explanations || state.flags.ai_recommend || state.flags.ai_group_summary
        : state.flags.ai_signals;
      if (!enabled) return unavailable;
      const payload: Record<string, unknown> = {};
      if (action === 'ai-consent-set') {
        if (input.status !== 'granted' && input.status !== 'declined') return unavailable;
        payload.status = input.status;
      } else if (action === 'ai-profile-set') {
        if (typeof input.learningEnabled !== 'boolean') return unavailable;
        payload.learningEnabled = input.learningEnabled;
      } else if (action === 'ai-profile-remove') {
        if (!validMeal(input.id)) return unavailable;
        payload.id = input.id;
      }
      const { data, error } = await db.rpc('ai_profile', { actor, operation: action, payload,
        ...(deps.verifiedSessionDigest && action !== 'ai-profile-get' ? {session_digest: deps.verifiedSessionDigest} : {}),
      });
      return error || !data || data.error ? unavailable : data;
    }
    const meal = input.id ?? input.mealId;
    if (!validMeal(meal)) return unavailable;
    if (action === 'ai-dismiss') {
      if (
        !state.flags.ai_recommend || typeof input.name !== 'string' || !input.name.trim() ||
        input.name.length > 450 ||
        input.placeId !== undefined &&
          (typeof input.placeId !== 'string' || !/^[\w-]{1,255}$/.test(input.placeId))
      ) return unavailable;
      const saved = await recordCards(db, actor, meal, 'dismissed', [{
        name: input.name,
        placeId: input.placeId as string | undefined,
      }]);
      return saved ? { ok: true } : unavailable;
    }
    const skill = (deps.skills || createSkills()).get(action);
    if (!skill || !state.flags[skill.flag]) return unavailable;
    const { data, error } = await db.rpc('ai_context', { actor, meal });
    if (error || !data || data.error || !Array.isArray(data.dinner)) return unavailable;
    const projection: Projection = {
      dinner: data.dinner,
      suggestions: data.suggestions,
      lists: data.lists,
      votes: data.votes,
      ownVotes: data.ownVotes,
      location: data.location,
      matcherSummary: data.matcherSummary,
      signals: state.flags.ai_signals && state.learningEnabled ? data.signals : [],
    };
    const facts = await (deps.providers || createProviders()).collect(actor, projection);
    const matcherSummary = facts.find((f) => f.kind === 'matcher_summary')?.name;
    const result = await skill.run({
      db,
      actor,
      meal,
      state,
      ranked: rank(facts),
      location: projection.location,
      matcherSummary,
      guards: deps.guards || createGuards(),
      deps: {env: deps.env, fetch: deps.fetch},
    });
    return { ...result, ...(matcherSummary ? { matcherSummary } : {}) };
  } catch {
    if (input.action === 'ai-bio-draft') return {draft: null};
    return unavailable;
  }
}
