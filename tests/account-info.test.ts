import {strict as assert} from 'node:assert';
import {generateKeyPair, exportJWK, SignJWT} from 'npm:jose@6.2.12';
import {WEB_ORIGIN, GOOGLE_WEB_CLIENT_ID} from '../supabase/functions/_shared/native-auth.ts';

Deno.test('account-info reads only the verified caller’s link and canonical email', async () => {
  const originalFetch = globalThis.fetch, originalServe = Deno.serve, originalGet = Deno.env.get;
  const env: Record<string, string> = {
    SUPABASE_URL: 'https://synthetic.invalid', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-key',
  };
  const {privateKey, publicKey} = await generateKeyPair('RS256');
  const jwk = {...await exportJWK(publicKey), kid: 'test', alg: 'RS256', use: 'sig'};
  const googleSub = '1122334455', microsoftSub = 'subject-ms';
  const googleToken = await new SignJWT({sub: googleSub, email_verified: true, email: 'claim@example.com'})
    .setProtectedHeader({alg: 'RS256', kid: 'test'}).setIssuer('https://accounts.google.com')
    .setAudience(GOOGLE_WEB_CLIENT_ID).setIssuedAt().setExpirationTime('1h').sign(privateKey);
  const rememberedToken = 'nocturne_' + '1'.repeat(64);
  let handler: (req: Request) => Promise<Response>;
  let microsoft = false, linked = false, email: string | null = null;
  const reads: string[] = [];
  Deno.env.get = key => env[key];
  Deno.serve = ((h: typeof handler) => {handler = h; return {};}) as typeof Deno.serve;
  globalThis.fetch = async (target, init = {}) => {
    const url = new URL(String(target));
    assert.equal(init.method ?? 'GET', 'GET', 'The account lookup must only read');
    if (url.href === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({keys: [jwk]});
    assert.equal(url.origin, 'https://synthetic.invalid');
    const table = url.pathname.split('/').at(-1)!;
    reads.push(table);
    if (table === 'meal_remembered_sessions') {
      assert.match(url.searchParams.get('token_hash') ?? '', /^eq\.[0-9a-f]{64}$/);
      assert.ok(url.searchParams.has('expires_at'));
      return Response.json({account: microsoft ? microsoftSub : googleSub, microsoft, display_name: 'Tester'});
    }
    if (table === 'meal_microsoft_links') {
      assert.equal(url.searchParams.get('select'), 'google_sub');
      assert.equal(url.searchParams.get(microsoft ? 'microsoft_sub' : 'google_sub'), 'eq.' + (microsoft ? microsoftSub : googleSub));
      return Response.json(linked ? {google_sub: googleSub} : null);
    }
    assert.equal(table, 'meal_calendar_profiles');
    assert.equal(url.searchParams.get('select'), 'email');
    assert.equal(url.searchParams.get('account'), 'eq.' + (microsoft && !linked ? 'microsoft:' + microsoftSub : googleSub));
    return Response.json(email ? {email} : null);
  };
  async function call(token: string) {
    reads.length = 0;
    const response = await handler(new Request('https://synthetic.invalid/functions/v1/meal-planner', {
      method: 'POST',
      headers: {origin: WEB_ORIGIN, ...(token ? {authorization: 'Bearer ' + token} : {}),
        // Remembered sessions must take their provider from the session row.
        ...(token === rememberedToken && !microsoft ? {'authorization-provider': 'microsoft'} : {})},
      body: JSON.stringify({action: 'account-info', actor: 'other-user', microsoft: !microsoft, email: 'other@example.com'}),
    }));
    return {status: response.status, body: await response.json()};
  }
  try {
    await import('../supabase/functions/meal-planner/index.ts');
    assert.equal((await call('')).status, 401);
    assert.deepEqual(reads, []);
    for (microsoft of [false, true]) {
      for (linked of [false, true]) {
        email = linked ? 'canonical@example.com' : null;
        assert.deepEqual(await call(rememberedToken), {
          status: 200, body: {provider: microsoft ? 'microsoft' : 'google', linked, email},
        });
        assert.deepEqual(reads, ['meal_remembered_sessions', 'meal_microsoft_links', 'meal_calendar_profiles']);
      }
    }
    microsoft = false;
    assert.deepEqual(await call(googleToken), {status: 200, body: {provider: 'google', linked: true, email}});
    assert.deepEqual(reads, ['meal_microsoft_links', 'meal_calendar_profiles']);
  } finally {
    globalThis.fetch = originalFetch;
    Deno.serve = originalServe;
    Deno.env.get = originalGet;
  }
});
