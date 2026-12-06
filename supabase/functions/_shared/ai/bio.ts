import { createBilling } from './billing.ts';
import type { Database, State } from './flags.ts';
import type { Dependencies } from './explain.ts';
import { preflight } from './guardrails.ts';
import type { Guards } from './guardrails.ts';
import { cost, providerFor, readConfig } from './model.ts';
import * as prompt from './prompts/food_bio.v1.ts';

declare const Deno: { env: { get(name: string): string | undefined } };

// Taste events currently have venue labels, not structured cuisines. SQL
// matches this server-owned dictionary and returns only its terms, in rank order.
const foods: Record<string, string> = {
  sushi: 'sushi', ramen: 'ramen', udon: 'udon', pho: 'pho', noodle: 'noodles', noodles: 'noodles',
  pizza: 'pizza', pizzeria: 'pizza', pasta: 'pasta', tapas: 'tapas', taco: 'tacos', tacos: 'tacos',
  taqueria: 'tacos', burrito: 'burritos', dumpling: 'dumplings', dumplings: 'dumplings',
  seafood: 'seafood', sandwich: 'sandwiches', burger: 'burgers', burgers: 'burgers',
  bbq: 'barbecue', barbecue: 'barbecue', curry: 'curry', falafel: 'falafel', kebab: 'kebabs',
  bakery: 'baked goods', gelato: 'gelato', coffee: 'coffee',
  italian: 'Italian food', japanese: 'Japanese food', mexican: 'Mexican food', thai: 'Thai food',
  chinese: 'Chinese food', korean: 'Korean food', indian: 'Indian food', vietnamese: 'Vietnamese food',
  greek: 'Greek food', mediterranean: 'Mediterranean food', lebanese: 'Lebanese food',
  ethiopian: 'Ethiopian food', brazilian: 'Brazilian food', peruvian: 'Peruvian food',
};

export function validateBio(payload: unknown, categories: string[]): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
    Object.keys(payload).length !== 1 || !('bio' in payload)) return null;
  const bio = payload.bio;
  if (typeof bio !== 'string' || bio.length > 280 || !bio.endsWith('.')) return null;
  const opening = prompt.openings.find((phrase) => bio.startsWith(phrase + ' '));
  if (!opening) return null;
  const list = bio.slice(opening.length + 1, -1);
  const chosen = list.split(/, and | and |, /);
  if (chosen.length > 3 || new Set(chosen).size !== chosen.length || !chosen.every((item) => categories.includes(item))) return null;
  const expected = chosen.length === 3 ? chosen[0] + ', ' + chosen[1] + ', and ' + chosen[2] : chosen.join(' and ');
  // Exact grounded phrases prevent names (including lowercase), addresses,
  // contact information, citation markers and invented tastes in the draft.
  return expected === list ? bio : null;
}

export async function draftBio(db: Database, actor: string, state: State, deps: Dependencies, guards: Guards) {
  const config = readConfig(deps.env || ((key) => Deno.env.get(key)));
  const provider = providerFor(config);
  // The only variable input is at most three labels from the dictionary.
  // Reserve the full prompt/schema plus three longest labels and message framing.
  const longestLabel = Math.max(...Object.values(foods).map((s) => s.length));
  const maxInput = new TextEncoder().encode(prompt.instructions + JSON.stringify(prompt.format)).length +
    JSON.stringify({foods: Array(3).fill('x'.repeat(longestLabel))}).length + 64;
  const billing = createBilling(db, actor, null, 'ai-bio-draft', config, prompt, cost(config, maxInput, prompt.outputLimit));
  const denial = preflight(guards, state, billing.configured, {skill: 'ai-bio-draft'});
  if (denial || !provider) {
    if (denial === 'configuration') await billing.log('fallback', denial);
    return null;
  }
  const {data, error} = await db.rpc('ai_bio_tastes', {actor, food_terms: Object.keys(foods)});
  if (error || !Array.isArray(data) || !data.length || data.length > 8 ||
    !data.every((term) => typeof term === 'string' && Object.hasOwn(foods, term))) {
    await billing.log('fallback', 'input_guard');
    return null;
  }
  const categories = [...new Set<string>(data.map((term) => foods[term]))].slice(0, 3);
  const input = JSON.stringify({foods: categories});
  if (input.includes(config.key)) {
    await billing.log('fallback', 'input_guard');
    return null;
  }
  const reservation = await billing.reserve();
  if (!reservation) {
    await billing.log('fallback', 'reservation_denied');
    return null;
  }
  const response = await provider.generate(config, input, deps.fetch || fetch, prompt);
  const draft = response.error ? null : validateBio(response.payload, categories);
  const reconciled = await billing.finish(reservation, response, draft ? 'success' : 'fallback',
    response.error ?? (draft ? null : 'invalid_response'));
  return reconciled ? draft : null;
}
