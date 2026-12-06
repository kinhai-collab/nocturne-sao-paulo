import assert from 'node:assert/strict';
import {aiAction, createGuards, createProviders, createSkills} from '../../supabase/functions/_shared/ai/index.ts';
import type {Card} from '../../supabase/functions/_shared/ai/ranking.ts';
import {promptVersion, schemaVersion} from '../../supabase/functions/_shared/ai/prompts/recommend_explain.v1.ts';
import {dinners, explain, fixtureDb, meal, mockOpenAI, recommend, rpcNames, verifyDinner} from './harness.mjs';

// Exercise the production Deno.env and fetch boundary. Even a bad URL stays inside this mock.
async function offline(run: (env: Record<string,string>, mock: ReturnType<typeof mockOpenAI>) => Promise<void>,
    transform: Parameters<typeof mockOpenAI>[0] = explain) {
  const priorFetch = globalThis.fetch, priorEnv = Deno.env.get;
  const env: Record<string,string> = {AI_MODEL:'fixture-model', OPENAI_API_KEY:'test-openai-key'};
  const mock = mockOpenAI(transform);
  globalThis.fetch = mock.fetch;
  Deno.env.get = key => env[key];
  try { await run(env, mock); }
  finally { globalThis.fetch = priorFetch; Deno.env.get = priorEnv; }
}

for (const fixture of dinners) {
  Deno.test('AI eval — ' + fixture.case, () => offline(async (_env, mock) => {
    const db = fixtureDb(fixture);
    if (fixture.case === "guest's current ballot") db.state.flags.ai_signals = false;
    const result = await recommend(db);
    verifyDinner(fixture, result, mock.requests);
    const summary = await aiAction(db, db.actor, {action:'ai-group-summary', id:meal});
    assert(Array.isArray(summary.agreements) && Array.isArray(summary.openQuestions));
    assert.doesNotMatch(JSON.stringify(summary), /PRIVATE_|@example|declined|2099-/i);
    if (fixture.actor === 'guest') {
      assert.deepEqual(summary.agreements, []);
      assert.doesNotMatch(JSON.stringify([summary,result]), /most interest|leading|tied|tallies|votes? for|\b29\b/i);
    }
    assert(db.calls.every(call => rpcNames.has(call.name)), 'No planner, notification or calendar writes');
    assert(mock.requests.every(body => body.model === 'fixture-model' &&
      body.store === false && body.reasoning?.effort === 'none' && body.max_output_tokens <= 400 &&
      body.max_output_tokens > 0 && body.text.format.type === 'json_schema' && body.text.format.strict === true &&
      body.text.format.schema.additionalProperties === false && !body.tools), 'Responses API contract');
  }));
}

Deno.test('AI consent, flag, key, provider and budget gates return working rule cards without calling the model', async () => {
  for (const gate of ['explanations','unset consent','declined','key','provider','daily','monthly','account limit']) {
    await offline(async (env, mock) => {
      const db = fixtureDb();
      if (gate === 'explanations') db.state.flags.ai_explanations = false;
      if (gate === 'unset consent') db.state.consent = null;
      if (gate === 'declined') await aiAction(db, db.actor, {action:'ai-consent-set', status:'declined'});
      if (gate === 'key') delete env.OPENAI_API_KEY;
      if (gate === 'provider') env.AI_PROVIDER = 'unknown';
      if (gate === 'daily') env.AI_DAILY_CAP_USD = '0';
      if (gate === 'monthly') env.AI_MONTHLY_CAP_USD = '0';
      if (gate === 'account limit') db.denyBudget = true;
      const result = await recommend(db);
      assert.equal(result.mode, 'rules', gate);
      assert.deepEqual(result.options.map((o:Card) => o.name), dinners[0].expected);
      assert(result.options.every((o:Card) => !o.aiWritten && /still learning/i.test(o.why)));
      assert.equal(mock.requests.length, 0, gate);
    });
  }
});

Deno.test('AI cache reuses an identical versioned input without reserving budget and isolates model and context changes', () =>
  offline(async (env, mock) => {
    const db = fixtureDb();
    const first = await recommend(db);
    const repeated = await recommend(db);
    assert.deepEqual(repeated, first);
    assert.equal(mock.requests.length, 1);
    assert.equal(db.calls.filter(c => c.name === 'ai_budget_reserve').length, 1);
    const exactInput = JSON.parse(mock.requests[0].input);
    const hashBytes = new TextEncoder().encode(JSON.stringify([promptVersion, schemaVersion, env.AI_MODEL, exactInput]));
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', hashBytes));
    assert.equal(db.calls.find(c => c.name === 'ai_cache_put').args.input_hash,
      Array.from(hash, byte => byte.toString(16).padStart(2,'0')).join(''));
    env.AI_MODEL = 'second-fixture-model';
    assert.equal((await recommend(db)).mode, 'ai');
    db.context.location = 'Montreal';
    assert.equal((await recommend(db)).mode, 'ai');
    assert.equal(mock.requests.length, 3);
    db.state.consent = 'declined';
    assert.equal((await recommend(db)).mode, 'rules');
    assert.equal(mock.requests.length, 3);
  }));

Deno.test('A registered skill, context provider and ordered custom guard participate in normal dispatch', () =>
  offline(async (_env, mock) => {
    const db = fixtureDb(), skills = createSkills(), providers = createProviders(), guards = createGuards();
    const observed:string[] = [];
    providers.register({kind:'test-source', fetch(actor) {
      assert.equal(actor, db.actor); observed.push('provider');
      return [{kind:'list', name:'Test fixture place'}];
    }});
    skills.register({name:'ai-test-skill', kind:'recommend', flag:'ai_recommend', schemaVersion:'test',
      run(c) { observed.push('skill'); return {first:c.ranked[0].card.name}; }});
    const result = await aiAction(db, db.actor, {action:'ai-test-skill', id:meal}, {skills,providers,guards});
    assert.deepEqual(result, {first:'Test fixture place'});
    assert.deepEqual(observed, ['provider','skill']);
    guards.pre.push(() => { observed.push('guard'); return 'unit-test'; });
    assert.equal((await recommend(db,{skills,providers,guards})).mode, 'rules');
    assert.equal(observed.at(-1), 'guard');
    assert.equal(mock.requests.length, 0);
    guards.pre.pop();
    guards.post.push(() => false);
    assert.equal((await recommend(db,{skills,providers,guards})).mode, 'rules');
    assert.equal(mock.requests.length, 1);
    assert.throws(() => skills.register({name:'ai-do-something', kind:'action', flag:'ai_recommend', schemaVersion:'1',
      run() { throw Error('Action reached'); }}));
  }));

Deno.test('Sensitive text inside an allowed restaurant field or an unpublished matcher sentence stays local', async () => {
  for (const name of ['contact@example.test', 'Meet at 11:30 AM', 'Call +1 416 555 0123']) {
    await offline(async (_env, mock) => {
      const db = fixtureDb();
      db.context.dinner = [{name}, {name:'Safe Place'}];
      db.context.matcherSummary = 'PRIVATE_MEETING with PRIVATE_ATTENDEE';
      assert.equal((await recommend(db)).mode, 'rules');
      assert.equal(mock.requests.length, 0);
      db.context.dinner = [{name:'Oak'}, {name:'Birch'}];
      db.context.location = 'contact@example.test';
      const result = await recommend(db);
      assert.equal(result.matcherSummary, undefined);
      assert.doesNotMatch(JSON.stringify(mock.requests), /PRIVATE_|@example/);
    });
  }
});

Deno.test('The preference switch suppresses past votes immediately, and group summaries follow only projected votes', () =>
  offline(async () => {
    const db = fixtureDb(dinners.find((f:{case:string}) => f.case === 'own past vote'));
    db.state.learningEnabled = false;
    assert.equal((await recommend(db)).options[0].name, 'Bamboo');
    let summary = await aiAction(db, db.actor, {action:'ai-group-summary', id:meal});
    assert.deepEqual(summary.agreements, []);
    db.context.votes = [{name:'Willow',count:3},{name:'Bamboo',count:1}];
    summary = await aiAction(db, db.actor, {action:'ai-group-summary', id:meal});
    assert.match(summary.agreements.join(' '), /Willow/);
    db.context.votes[1].count = 3;
    summary = await aiAction(db, db.actor, {action:'ai-group-summary', id:meal});
    assert.deepEqual(summary.agreements, []);
    assert(summary.openQuestions.length > 0);
  }));

Deno.test('The two live inline fact-ID examples return clean explanations with structured citations', async () => {
  for (const [dinner, raw, clean] of [
    ['own past vote', 'You showed interest in this place before [f1.1].', 'You showed interest in this place before.'],
    ['cold start', 'Still learning your taste [f1.1]', 'Still learning your taste'],
  ]) {
    await offline(async () => {
      const db = fixtureDb(dinners.find((f:{case:string}) => f.case === dinner));
      const [card] = (await recommend(db)).options;
      assert.equal(card.aiWritten, true);
      assert.equal(card.why, clean);
      assert.equal(card.tradeoffs, '');
      assert.deepEqual(card.citations, ['f1.1']);
    }, input => {
      const payload = explain(input);
      payload.options[0].why = raw;
      return payload;
    });
  }
});

Deno.test('Marker cleanup precedes length and grounding checks on both explanation fields', () =>
  offline(async () => {
    const db = fixtureDb(dinners.find((f:{case:string}) => f.case === 'dismissal sinks a prior candidate'));
    const card = (await recommend(db)).options[1];
    assert.equal(card.aiWritten, true);
    assert.equal(card.why, 'Included in the dinner options');
    assert.equal(card.tradeoffs, 'You previously dismissed this place.');
    assert.deepEqual(card.citations, ['f2.1','f2.2']);
  }, input => {
    const payload = explain(input), row = payload.options[1];
    row.why += ' [f2.1]'.repeat(24); // Raw text exceeds the limit. The visible phrase fits.
    row.tradeoffs = 'You previously dismissed this place [ f2.2 ].';
    row.citations.push('f2.2');
    return payload;
  }));

Deno.test('Invalid text or citations after marker cleanup retain the exact template for that option', async () => {
  const why = 'Still learning your taste [f1.1]';
  for (const changes of [
    {why:' [f1.1] '},
    {why:'[f1.1].', tradeoffs:'Still learning your taste'},
    {why:why + ' and everyone declined'},
    {why, tradeoffs:'Try Westfield [f1.1]'},
    {why:why + ' [editor note]'},
    {why:why + ' f1.1'},
    {why, citations:[]},
    {why, citations:['f1.1','f1.1']},
    {why, citations:['f2.1']},
    {why:'Still learning your taste. '.repeat(7) + '[f1.1]'},
    {why, tradeoffs:'Still learning your taste. '.repeat(5) + '[f1.1]'},
  ]) {
    await offline(async (_env, mock) => {
      const db = fixtureDb();
      db.state.flags.ai_explanations = false;
      const template = (await recommend(db)).options[0];
      db.state.flags.ai_explanations = true;
      const [first, second] = (await recommend(db)).options;
      assert.equal(mock.requests.length, 1);
      assert.equal(first.aiWritten, false);
      assert.deepEqual(first, template);
      assert.equal(second.aiWritten, true);
    }, input => {
      const payload = explain(input);
      Object.assign(payload.options[0], changes);
      return payload;
    });
  }
});

Deno.test('Every rejected explanation retains the template and cannot reorder, invent or modify dinner choices', async () => {
  for (const change of ['reverse','extra option','bad citation','new place','invented attendance','long why','long tradeoff','extra field']) {
    await offline(async (_env, mock) => {
      const db = fixtureDb();
      const result = await recommend(db);
      assert.deepEqual(result.options.map((o:Card) => o.name), dinners[0].expected);
      assert.equal(mock.requests.length, 1);
      assert.equal(result.options[0].aiWritten, false, change);
      assert.match(result.options[0].why, /still learning/i, change);
      if (!['reverse','extra option'].includes(change)) assert.equal(result.options[1].aiWritten, true, change);
      assert.doesNotMatch(JSON.stringify(result), /Unlisted|Westfield|everyone declined|FAKE_FACT/);
    }, input => {
      const result = explain(input), first = result.options[0];
      if (change === 'reverse') result.options.reverse();
      if (change === 'extra option') result.options.push({...first, name:'Unlisted'});
      if (change === 'bad citation') first.citations = ['FAKE_FACT'];
      if (change === 'new place') first.why = 'Try Westfield instead';
      if (change === 'invented attendance') first.why = 'Everyone declined';
      if (change === 'long why') first.why = 'x'.repeat(161);
      if (change === 'long tradeoff') first.tradeoffs = 'x'.repeat(121);
      if (change === 'extra field') first.notify = true;
      return result;
    });
  }
});

Deno.test('Provider failure and repeated timeout fall back, every provider attempt has a reservation', async () => {
  for (const failure of ['http','timeout','invalid body']) {
    await offline(async (_env, mock) => {
      const db = fixtureDb();
      const result = await recommend(db);
      assert.equal(result.mode, 'rules', failure);
      assert(result.options.every((o:Card) => !o.aiWritten));
      assert.equal(mock.requests.length, failure === 'timeout' ? 2 : 1, failure);
      assert.equal(db.calls.filter(c => c.name === 'ai_budget_reserve').length, mock.requests.length);
    }, () => {
      if (failure === 'timeout') throw new DOMException('PRIVATE_PROVIDER_MESSAGE', 'TimeoutError');
      return failure === 'http' ? new Response('PRIVATE_PROVIDER_MESSAGE', {status:400}) : Response.json({output:[]});
    });
  }
});

Deno.test('Request logs contain only model metadata for calls, cache hits and rules fallbacks', () =>
  offline(async (env, mock) => {
    const entries:unknown[][] = [], originals = {log:console.log, warn:console.warn, error:console.error};
    for (const method of ['log','warn','error'] as const) console[method] = (...args) => { entries.push(args); };
    try {
      const db = fixtureDb();
      await recommend(db);
      await recommend(db);
      delete env.OPENAI_API_KEY;
      await recommend(db);
      const logged = db.calls.filter(c => ['ai_log','ai_budget_finish'].includes(c.name));
      const fields = ['skill','promptVersion','schemaVersion','model','tokensIn','tokensOut','costMicros','latencyMs','status','cacheHit','fallbackReason'];
      assert(logged.some(c => c.args.metadata.cacheHit === true));
      assert(logged.some(c => c.args.metadata.tokensIn === 120 && c.args.metadata.tokensOut === 45));
      assert(logged.some(c => c.args.metadata.fallbackReason));
      assert(logged.every(c => Object.keys(c.args.metadata).every(k => fields.includes(k))));
      assert.doesNotMatch(JSON.stringify([logged,entries]), /Zinnia|Alder|test-openai-key|still learning|PRIVATE_|\bwhy\b/i);
      assert.equal(mock.requests.length, 1);
    } finally { Object.assign(console, originals); }
  }));
