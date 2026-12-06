import assert from 'node:assert/strict';
import {flagNames} from '../../supabase/functions/_shared/ai/flags.ts';
import {explain, fixtureDb, meal, mockOpenAI, recommend, rpcNames} from './harness.mjs';

Deno.test('Recommendation v2 uses structured citations in the provider request, returned cards and cache', async () => {
  const db = fixtureDb();
  const env:Record<string,string> = {AI_MODEL:'fixture-model', OPENAI_API_KEY:'test-openai-key'};
  const mock = mockOpenAI(input => {
    const payload = explain(input);
    const first = payload.options[0];
    first.why += ` [${first.citations[0]}]`;
    return payload;
  });
  const deps = {env:(key:string) => env[key], fetch:mock.fetch};
  const result = await recommend(db, deps);
  assert.equal(mock.requests.length, 1);
  const [request] = mock.requests;
  assert.match(request.instructions, /IDs only in the citations array/i);
  assert.match(request.instructions, /never put IDs, \[f1\.1\] markers or citation tokens in why or tradeoffs/i);
  assert.equal(request.model, 'fixture-model');
  assert.equal(request.store, false);
  assert.deepEqual(request.reasoning, {effort:'none'});
  assert.equal(request.max_output_tokens, 400);
  assert.equal(request.tools, undefined);
  const stringField = {type:'string'};
  assert.deepEqual(request.text.format, {
    type:'json_schema', name:'recommend_explain_v1', strict:true,
    schema:{
      type:'object', additionalProperties:false, required:['options'],
      properties:{options:{type:'array', items:{
        type:'object', additionalProperties:false, required:['name','why','tradeoffs','citations'],
        properties:{name:stringField, why:stringField, tradeoffs:stringField,
          citations:{type:'array', items:stringField}},
      }}},
    },
  });

  const expected = explain(JSON.parse(request.input));
  assert.equal(result.mode, 'ai');
  for (const [index, row] of expected.options.entries()) {
    const {name, why, tradeoffs, citations, aiWritten} = result.options[index];
    assert.equal(aiWritten, true);
    assert.deepEqual({name, why, tradeoffs, citations}, row);
  }
  assert.equal(db.cache.size, 1);
  assert.deepEqual([...db.cache.values()][0], expected);
  assert.deepEqual(await recommend(db, deps), result);
  assert.equal(mock.requests.length, 1);
  assert.equal(db.calls.filter(c => c.name === 'ai_budget_reserve').length, 1);
  const logs = db.calls.filter(c => c.name === 'ai_budget_finish' || c.name === 'ai_log');
  assert.deepEqual(logs.map(c => c.args.metadata.status), ['success','cache_hit']);
  for (const {args} of logs) {
    assert.equal(args.metadata.promptVersion, 'recommend_explain.v2');
    assert.equal(args.metadata.schemaVersion, '1');
  }
});

Deno.test('Meal-planner AI dispatch verifies the owner, enforces capability flags and cannot call dinner write paths', async () => {
  const prior = {fetch:globalThis.fetch, serve:Deno.serve, get:Deno.env.get, runtime:(globalThis as any).EdgeRuntime};
  const env:Record<string,string> = {SUPABASE_URL:'https://synthetic.invalid', SUPABASE_SERVICE_ROLE_KEY:'test-service',
    OPENAI_API_KEY:'test-openai-key', AI_MODEL:'fixture-model'};
  const mock = mockOpenAI(), db = fixtureDb();
  const paths:string[] = [], writes:any[] = [], jobs:Promise<unknown>[] = [];
  let handler:(req: Request) => Promise<Response>, brokenSignals = false, rejectOriginal = false;
  Deno.serve = ((callback:typeof handler) => { handler = callback; return {}; }) as typeof Deno.serve;
  Deno.env.get = key => env[key];
  (globalThis as any).EdgeRuntime = {waitUntil:(p:Promise<unknown>) => jobs.push(p)};
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.origin === 'https://api.openai.com') return mock.fetch(url, init);
    assert.equal(url.origin, env.SUPABASE_URL);
    const name = url.pathname.split('/').at(-1)!;
    paths.push(name);
    if (name === 'meal_remembered_sessions') return Response.json({account:'provider-subject', microsoft:true, display_name:'Synthetic'});
    if (name === 'meal_microsoft_links') return Response.json({google_sub:db.actor});
    if (name === 'meal_calendar_profiles') return Response.json(null);
    if (name === 'meal_calendar_claim') return Response.json([]);
    if (name === 'meal_plans') return Response.json({details:{restaurant:'',hostName:'Host'}});
    const args = JSON.parse(String(init.body));
    if (name === 'meal_microsoft_action') {
      writes.push(args);
      return Response.json(rejectOriginal ? {error:'existing action failed'} : {id:meal});
    }
    if (brokenSignals && ['ai_state','ai_signals_append','ai_cards'].includes(name)) return new Response(null, {status:503});
    return Response.json((await db.rpc(name,args)).data);
  };
  async function call(body: Record<string,unknown>, signedIn = true) {
    const result = await handler(new Request(env.SUPABASE_URL + '/functions/v1/meal-planner', {
      method:'POST', headers:{origin:'https://kinhai-collab.github.io',
        ...(signedIn ? {authorization:'Bearer nocturne_' + 'a'.repeat(64)} : {})}, body:JSON.stringify(body),
    }));
    return {status:result.status, body:await result.json()};
  }
  const unavailable = {status:409,body:{error:'unavailable'}};
  try {
    await import('../../supabase/functions/meal-planner/index.ts');
    assert.equal((await call({action:'ai-recommend',id:meal}, false)).status, 401);
    assert.deepEqual(paths, []);
    assert.equal((await call({action:'ai-recommend',id:meal})).body.mode, 'ai');
    assert.equal((await call({action:'ai-group-summary',id:meal})).status, 200);
    assert(paths.every(n => rpcNames.has(n) || ['meal_remembered_sessions','meal_microsoft_links'].includes(n)), paths.join(','));
    assert.equal(writes.length, 0);
    assert.equal(mock.requests.length, 1);
    assert.equal((await call({action:'ai-consent-set', status:'granted', session_digest:'client-supplied'})).status, 200);
    const verifiedDigest = db.calls.find(c => c.name === 'ai_profile')?.args.session_digest;
    const token = new TextEncoder().encode('nocturne_' + 'a'.repeat(64));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', token));
    assert.equal(verifiedDigest, Array.from(digest, b => b.toString(16).padStart(2,'0')).join(''));
    assert(!JSON.stringify(mock.requests).includes(verifiedDigest));
    db.unavailable = true;
    assert.deepEqual(await call({action:'ai-recommend',id:meal}), unavailable);
    assert.deepEqual(await call({action:'ai-group-summary',id:meal}), unavailable);
    db.unavailable = false;
    assert.deepEqual(await call({action:'ai-profile-get',account:'another-person'}), unavailable);
    assert.deepEqual(await call({action:'ai-profile-clear',owner:'another-person'}), unavailable);
    for (const flag of flagNames) db.state.flags[flag] = false;
    for (const action of ['ai-recommend','ai-group-summary','ai-consent-set','ai-profile-get','ai-profile-set',
      'ai-profile-clear','ai-profile-remove','ai-dismiss','ai-unknown']) {
      assert.deepEqual(await call({action,id:meal,status:'granted',learningEnabled:true}), unavailable, action);
    }
    const info = await call({action:'account-info',includeAiCapabilities:true});
    assert.equal(info.status, 200);
    assert(!('aiCapabilities' in info.body));
    assert.equal(mock.requests.length, 1);

    // Observer failures must leave the original status and exact JSON untouched.
    db.state.flags.ai_signals = true;
    brokenSignals = true;
    const vote = {action:'vote', id:meal, vote:{times:[],restaurants:['Zinnia']}};
    assert.deepEqual(await call(vote), {status:200,body:{id:meal}});
    brokenSignals = false;
    const before = db.calls.length;
    rejectOriginal = true;
    assert.deepEqual(await call(vote), {status:409,body:{error:'existing action failed'}});
    assert.equal(db.calls.length, before, 'Failed actions generate no taste signals');
    rejectOriginal = false;
    const privateTime = '2099-01-01T15:30:00.000Z';
    for (const action of [
      vote, {action:'suggest', id:meal, restaurant:'Palm', placeId:'palm'},
      {action:'respond', id:meal, version:1, vote:{times:[privateTime],restaurants:['Olive']},attendance:'declined'},
      {action:'rsvp', id:meal, attendance:'maybe'},
    ]) assert.deepEqual(await call(action), {status:200, body:{id:meal}});
    const batches = db.calls.filter(c => c.name === 'ai_signals_append').map(c => c.args);
    assert.equal(batches.length, 4);
    assert.deepEqual(batches.flatMap(b => b.events.map((e:{kind:string}) => e.kind)).sort(), ['rsvp','rsvp','suggest','vote','vote']);
    assert(batches.every(e => e.actor === 'host' && e.meal === meal));
    assert.doesNotMatch(JSON.stringify(batches), /2099|declined|maybe|attendance|times|provider-subject/);
    db.state.flags.ai_recommend = true;
    await call({action:'manage',id:meal,version:1,details:{title:'Dinner',location:'Toronto',duration:90,
      times:[],restaurants:['Palm'],guests:[],attending:[],status:'Unbooked',selectedTime:'',restaurant:'Palm',
      venues:[{name:'Palm',placeId:'palm'}]}});
    assert(db.calls.some(c => c.name === 'ai_cards' && c.args.state === 'chosen' && c.args.cards[0].name === 'Palm'));
  } finally {
    await Promise.allSettled(jobs);
    globalThis.fetch = prior.fetch; Deno.serve = prior.serve; Deno.env.get = prior.get;
    (globalThis as any).EdgeRuntime = prior.runtime;
  }
});
