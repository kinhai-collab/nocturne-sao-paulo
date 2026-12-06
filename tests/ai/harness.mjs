import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {aiAction} from '../../supabase/functions/_shared/ai/index.ts';

export const dinners = JSON.parse(readFileSync(new URL('./dinners.json', import.meta.url), 'utf8'));
export const meal = '11111111-1111-4111-8111-111111111111';
export const flags = {ai_signals:true, ai_recommend:true, ai_group_summary:true, ai_explanations:true};
export const rpcNames = new Set(['ai_state','ai_context','ai_profile','ai_log','ai_signal','ai_cards',
  'ai_cache_get','ai_cache_put','ai_budget_reserve','ai_budget_finish','ai_signals_append','ai_bio_tastes']);

// Replace only storage. Both the offline suite and the opt-in provider eval use the shipped orchestrator.
export function fixtureDb(fixture = dinners[0], reservations = new Map()) {
  const actor = fixture.actor || 'host', calls = [], cache = new Map();
  /** @type {import('../../supabase/functions/_shared/ai/flags.ts').State} */
  const state = {flags:{...flags}, consent:'granted', learningEnabled:true};
  const context = {dinner:[], suggestions:[], votes:[], lists:[], signals:[], ...fixture.context};
  const db = {
    actor, calls, cache, context, state, denyBudget:false, unavailable:false,
    async rpc(name, args) {
      calls.push({name, args});
      assert(rpcNames.has(name), 'Unexpected database call: ' + name);
      assert.equal(args.actor, actor, 'Every AI RPC receives the verified actor');
      if (name === 'ai_log' || name === 'ai_budget_reserve') assert.equal(args.meal, meal);
      let data = null;
      switch (name) {
        case 'ai_state': data = state; break;
        case 'ai_context':
          data = !db.unavailable && args.meal === meal ? context : {error:'unavailable'};
          break;
        case 'ai_cache_get': data = cache.get(args.input_hash) ?? null; break;
        case 'ai_cache_put': cache.set(args.input_hash, args.payload); break;
        case 'ai_budget_reserve': {
          const previous = [...reservations.values()];
          const total = previous.reduce((sum, request) => sum + request.cost, 0) + args.estimated;
          data = !db.denyBudget && previous.filter(r => r.actor === actor).length < 30 &&
            total <= Math.min(args.daily_cap, args.monthly_cap);
          if (data) reservations.set(args.request_id, {actor,cost:args.estimated});
          break;
        }
        case 'ai_budget_finish':
          if (reservations.has(args.request_id)) reservations.set(args.request_id, {actor,cost:args.actual});
          data = true;
          break;
        case 'ai_profile':
          if (args.operation === 'ai-consent-set') state.consent = args.payload.status;
          data = {ok:true};
          break;
        case 'ai_log': case 'ai_signal': case 'ai_signals_append': case 'ai_cards': data = true; break;
      }
      return {data, error:null};
    },
  };
  return db;
}

export function explain(input) {
  return {options:input.options.map(option => ({
    name:option.name, why:option.facts[0].text, tradeoffs:'', citations:[option.facts[0].id],
  }))};
}

/** @param {(input: import('../../supabase/functions/_shared/ai/guardrails.ts').ModelInput, body: object, attempt: number) => unknown} transform */
export function mockOpenAI(transform = explain) {
  const requests = [];
  async function fetch(url, init) {
    assert.equal(String(url), 'https://api.openai.com/v1/responses');
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-openai-key');
    const body = JSON.parse(init.body);
    requests.push(body);
    const result = await transform(JSON.parse(body.input), body, requests.length);
    if (result instanceof Response) return result;
    return Response.json({status:'completed', output:[{type:'message', role:'assistant',
      content:[{type:'output_text', text:JSON.stringify(result)}]}],
      usage:{input_tokens:120,output_tokens:45}});
  }
  return {fetch, requests};
}

export function recommend(db, deps) {
  return aiAction(db, db.actor, {action:'ai-recommend', id:meal}, deps);
}

// Derive the oracle from fixture expectations and the facts actually sent, independently of the ranker.
export function verifyDinner(fixture, result, requests) {
  assert.deepEqual(result.options.map(option => option.name), fixture.expected, fixture.case);
  assert.equal(result.mode, fixture.rulesOnly ? 'rules' : 'ai', fixture.case);
  assert.equal(requests.length, fixture.rulesOnly ? 0 : 1, fixture.case);
  assert.equal(result.matcherSummary, fixture.context.matcherSummary);
  const options = requests.length ? JSON.parse(requests[0].input).options : [];
  result.options.forEach((option, index) => {
    assert(['dinner','suggestion','list'].includes(option.source));
    assert(['low','medium','high'].includes(option.confidence));
    assert(Object.keys(option).every(k => ['name','placeId','source','why','tradeoffs','confidence','citations','aiWritten'].includes(k)));
    assert.equal(option.aiWritten, !fixture.rulesOnly);
    assert(typeof option.why === 'string' && option.why.length > 0 && option.why.length <= 160);
    assert(typeof option.tradeoffs === 'string' && option.tradeoffs.length <= 120);
    assert(Array.isArray(option.citations) && option.citations.length > 0);
    if (options.length) {
      assert.equal(options[index].name, option.name);
      const ids = options[index].facts.map(fact => fact.id);
      assert(option.citations.every(citation => ids.includes(citation)), fixture.case);
    }
  });
  for (const body of requests) {
    const input = JSON.parse(body.input);
    const inputBytes = new TextEncoder().encode(body.instructions + JSON.stringify(body.text.format) + body.input).length;
    assert(inputBytes + 64 <= 1200, 'UTF-8 byte upper bound includes schema, instructions and framing');
    assert(Object.keys(input).every(key => ['options','location','matcherSummary'].includes(key)));
    assert.equal(input.matcherSummary || undefined, fixture.context.matcherSummary);
    for (const option of input.options) {
      assert(Object.keys(option).every(key => ['name','placeId','source','facts'].includes(key)));
      for (const fact of option.facts) assert.deepEqual(Object.keys(fact).sort(), ['id','text']);
    }
    const withoutSummary = {...input};
    delete withoutSummary.matcherSummary;
    assert.doesNotMatch(JSON.stringify(withoutSummary), /PRIVATE_|@example|\d{2}:\d{2}|\b(?:AM|PM)\b|2099-|busyBlocks|attendees/i);
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE_|@example|2099-|access_token|refresh_token|test-openai-key/);
  }
}
