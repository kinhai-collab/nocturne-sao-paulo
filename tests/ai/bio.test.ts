import assert from 'node:assert/strict';
import { aiAction, aiDiscovery, createGuards } from '../../supabase/functions/_shared/ai/index.ts';
import type { Guards } from '../../supabase/functions/_shared/ai/guardrails.ts';
import { validateBio } from '../../supabase/functions/_shared/ai/bio.ts';
import type { State } from '../../supabase/functions/_shared/ai/flags.ts';

const actor = 'bio-fixture-owner';
const sample = 'I have a soft spot for ramen and sushi.';
function fixture() {
  const state: State = {consent: 'granted', learningEnabled: true,
    flags: {ai_explanations: true, ai_recommend: true, ai_signals: true, ai_group_summary: false}};
  const calls: {name: string; args: Record<string, any>}[] = [], requests: any[] = [];
  const behavior = {terms: ['ramen', 'sushi'], grant: true, finish: true, status: 200, payload: {bio: sample}};
  const env: Record<string, string> = {OPENAI_API_KEY: 'test-openai-key', AI_MODEL: 'bio-fixture-model'};
  const db = {
    async rpc(name: string, args: Record<string, any>) {
      assert.equal(args.actor, actor);
      calls.push({name, args});
      switch (name) {
        case 'ai_state': return {data: state};
        case 'ai_bio_tastes': return {data: behavior.terms};
        case 'ai_log': return {data: true};
        case 'ai_budget_reserve': return {data: behavior.grant};
        case 'ai_budget_finish': return {data: behavior.finish};
        default: throw Error('Unexpected RPC ' + name);
      }
    },
  };
  const deps = {
    env: (name: string) => env[name],
    fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(url), 'https://api.openai.com/v1/responses');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-openai-key');
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({status: 'completed', output_text: JSON.stringify(behavior.payload),
        usage: {input_tokens: 93, output_tokens: 12}}, {status: behavior.status});
    },
  };
  return {calls, requests, behavior, state, env, db,
    run: (extra = {}, guards?: Guards) => aiAction(db, actor, {action: 'ai-bio-draft', ...extra}, {...deps, guards})};
}

Deno.test('food bio uses only dictionary categories, its versioned prompt and shared cost ledger', async () => {
  const f = fixture();
  assert.equal((await aiDiscovery(f.db, actor))?.learningEnabled, true);
  assert.deepEqual(await f.run({bio: 'My private existing draft', id: 'unrelated', foods: ['client dish'],
    history: [{name: 'Private Bistro', address: 'Private Street', attendee: 'private person'}]}), {draft: sample});
  assert.deepEqual(f.calls.map(c => c.name), ['ai_state','ai_state','ai_bio_tastes','ai_budget_reserve','ai_budget_finish']);
  assert.equal(f.requests.length, 1);
  const [request] = f.requests;
  assert.deepEqual(JSON.parse(request.input), {foods: ['ramen','sushi']});
  assert.equal(request.model, 'bio-fixture-model');
  assert.equal(request.store, false);
  assert.equal(request.text.format.name, 'food_bio_v1');
  assert.equal(request.text.format.strict, true);
  assert.equal(request.tools, undefined);
  assert.doesNotMatch(JSON.stringify(request), /private|fixture-owner|test-openai-key|client dish|unrelated/i);
  const reserve = f.calls.at(-2)!.args, finish = f.calls.at(-1)!.args;
  assert.equal(reserve.meal, null);
  assert.equal(reserve.skill, 'ai-bio-draft');
  assert.equal(finish.request_id, reserve.request_id);
  assert.equal(finish.actual, Math.ceil(93 * 0.10 + 12 * 0.50));
  assert.equal(finish.metadata.promptVersion, 'food_bio.v1');
  assert.equal(finish.metadata.schemaVersion, '1');
  assert.equal(finish.metadata.status, 'success');
  assert.doesNotMatch(JSON.stringify(finish.metadata), /sushi|ramen|fixture-owner|soft spot|private/i);
  delete f.env.AI_MODEL;
  assert.deepEqual(await f.run(), {draft: sample});
  assert.equal(f.requests.at(-1).model, 'gpt-6-luna');
  assert.notEqual(f.calls.at(-2)!.args.request_id, reserve.request_id);
});

Deno.test('an injected preflight guard can veto a bio before reading tastes or spending budget', async () => {
  const f = fixture(), guards = createGuards();
  let observed = false;
  guards.pre.push(gate => {
    assert.equal(gate.skill, 'ai-bio-draft');
    observed = true;
    return 'test_veto';
  });
  assert.deepEqual(await f.run({}, guards), {draft: null});
  assert.equal(observed, true);
  assert.deepEqual(f.calls.map(call => call.name), ['ai_state']);
  assert.equal(f.requests.length, 0);

  f.behavior.terms = ['sushi'];
  f.behavior.payload = {bio: 'I enjoy sushi.'};
  assert.deepEqual(await f.run(), {draft: 'I enjoy sushi.'});
});

Deno.test('bio gates reject disabled or unconsented accounts, empty profiles and failed reservations without a provider call', async () => {
  for (const gate of ['ai_explanations','ai_signals','ai_recommend'] as const) {
    const f = fixture();
    f.state.flags[gate] = false;
    assert.deepEqual(await f.run(), {draft: null});
    assert.deepEqual(f.calls.map(c => c.name), ['ai_state']);
    assert.equal(f.requests.length, 0);
  }
  for (const gate of ['declined','no_consent','learning_off','no_taste','venue','configuration','budget']) {
    const f = fixture();
    if (gate === 'declined') f.state.consent = 'declined';
    if (gate === 'no_consent') f.state.consent = null;
    if (gate === 'learning_off') f.state.learningEnabled = false;
    if (gate === 'no_taste') f.behavior.terms = [];
    if (gate === 'venue') f.behavior.terms = ['sushi','A private venue'];
    if (gate === 'configuration') f.env.AI_DAILY_CAP_USD = '0';
    if (gate === 'budget') f.behavior.grant = false;
    assert.deepEqual(await f.run(), {draft: null}, gate);
    assert.equal(f.requests.length, 0);
  }
  const f = fixture();
  assert.deepEqual(await f.run({owner: 'somebody-else'}), {error: 'unavailable'});
  assert.equal(f.calls.length, 0);
});

Deno.test('bio output requires one grounded short sentence and successful accounting', async () => {
  const foods = ['ramen', 'sushi', 'tacos'];
  assert.equal(validateBio({bio: 'I enjoy tacos, sushi, and ramen.'}, foods), 'I enjoy tacos, sushi, and ramen.');
  for (const invalid of [
    'I enjoy avery.', 'I enjoy sushi and Sam Jones.', 'I enjoy sushi at example.test.',
    'I enjoy sushi. https://site.test', 'I enjoy sushi. x@example.test', 'I enjoy sushi. +1 555 555 1212',
    'I enjoy sushi [f1.1].', 'I enjoy sushi 4b1357ed-6ce1-498e-a987-4a3b41c24a89.', 'I enjoy sushi\nand ramen.',
    'I enjoy pizza.', 'I enjoy sushi and sushi.', 'I enjoy ' + 'x'.repeat(272) + '.',
  ]) {
    assert.equal(validateBio({bio: invalid}, foods), null, invalid);
  }
  assert.equal(validateBio({bio: sample, extra: 'hidden notes'}, foods), null);
  for (const failure of ['provider', 'output', 'final_check']) {
    const f = fixture();
    if (failure === 'provider') f.behavior.status = 503;
    if (failure === 'output') f.behavior.payload = {bio: 'I enjoy pizza.'};
    if (failure === 'final_check') f.behavior.finish = false;
    assert.deepEqual(await f.run(), {draft: null});
    assert.equal(f.requests.length, 1);
    assert.equal(f.calls.at(-1)?.name, 'ai_budget_finish');
    if (failure !== 'final_check') assert.equal(f.calls.at(-1)?.args.metadata.status, 'fallback');
  }
});
