import {strict as assert} from 'node:assert';
import {generateKeyPair, exportJWK, SignJWT, jwtVerify} from 'npm:jose@6.2.12';
import {isAllowedOrigin, reflectOrigin, WEB_ORIGIN, NATIVE_ORIGIN, validateNativeInput,
  exchangeNativeSignIn, NativeAuthError, verifyGoogleIdentity, GOOGLE_WEB_CLIENT_ID,
  MICROSOFT_CLIENT_ID, MICROSOFT_TENANT, MICROSOFT_ISSUER, MICROSOFT_REDIRECT,
  type SignatureVerifier} from '../supabase/functions/_shared/native-auth.ts';

const iosId = '123456789-testclient.apps.googleusercontent.com';
const proof = {code: 'one-time-code', codeVerifier: 'v'.repeat(43), nonce: 'n'.repeat(32)};
const input = (provider = 'google') => ({action: 'native-signin', provider, ...proof, persistent: false});
const {privateKey, publicKey} = await generateKeyPair('RS256');
const now = Math.floor(Date.now() / 1000);
const google = {sub: '12345678', aud: iosId, azp: iosId, iss: 'https://accounts.google.com',
  exp: now + 600, iat: now, nonce: proof.nonce, email_verified: true, email: 'guest@example.com', name: 'Guest'};
const microsoft = {...google, sub: 'ms-sub', aud: MICROSOFT_CLIENT_ID, iss: MICROSOFT_ISSUER, tid: MICROSOFT_TENANT};
const sign = (claims: Record<string, unknown>, algorithm = 'RS256') =>
  new SignJWT(claims).setProtectedHeader({alg: algorithm}).sign(privateKey);
const verify: SignatureVerifier = (token, options) => jwtVerify(token, publicKey, options);
async function deps(claims: Record<string, unknown> = google) {
  const token = await sign(claims);
  return {googleIosClientId: iosId, fetch: (() => Promise.resolve(Response.json({
    id_token: token, access_token: 'discard-access', refresh_token: 'discard-refresh',
  }))) as typeof fetch, verifyGoogle: verify, verifyMicrosoft: verify};
}
async function rejectsAuth(run: () => Promise<unknown>, status = 401) {
  await assert.rejects(run, (error: NativeAuthError) => {
    assert.equal(error.status, status);
    assert.equal(error.message, status === 503 ? "Google sign-in for the app isn't set up yet." : "Sign-in didn't finish. Try again.");
    return true;
  });
}

Deno.test('CORS accepts and reflects only the two exact origins, on every response status', async () => {
  for (const origin of [WEB_ORIGIN, NATIVE_ORIGIN, '*', 'null', 'capacitor://localhost.evil',
    'https://kinhai-collab.github.io.evil.com', 'http://kinhai-collab.github.io', null]) {
    const allowed = origin === WEB_ORIGIN || origin === NATIVE_ORIGIN;
    assert.equal(isAllowedOrigin(origin), allowed);
    for (const status of [200, 204, 400, 401, 403, 405, 409, 413, 502, 503]) {
      const response = reflectOrigin(new Response(status === 204 ? null : '{}', {
        status, headers: {'Access-Control-Allow-Origin': 'stale', 'Cache-Control': 'no-store'},
      }), origin);
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), allowed ? origin : null);
      assert.equal(response.headers.get('Vary'), 'Origin');
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      assert.equal(response.status, status);
      await response.text();
    }
  }
});

Deno.test('native validation rejects malformed proofs, provider, persistence and Google linking', () => {
  validateNativeInput(input());
  validateNativeInput({...input('microsoft'), link: proof});
  for (const patch of [{action: 'remember'}, {provider: 'apple'}, {provider: null}, {persistent: 'true'},
    {persistent: undefined}, {code: ''}, {code: 'c'.repeat(2049)}, {code: 'bad code'}, {code: 'bad\ncode'},
    {code: 123}, {codeVerifier: 'v'.repeat(42)}, {codeVerifier: 'v'.repeat(129)}, {codeVerifier: 'v'.repeat(43) + '!'},
    {codeVerifier: 'v'.repeat(43) + '\n'}, {nonce: 'n'.repeat(15)}, {nonce: 'n'.repeat(129)}, {nonce: 'bad nonce'},
    {nonce: 'n'.repeat(16) + '\n'}, {link: proof}]) assert.throws(() => validateNativeInput({...input(), ...patch}), NativeAuthError);
  for (const link of [null, {}, [], {...proof, nonce: ''}, {...proof, code: 'bad code'}])
    assert.throws(() => validateNativeInput({...input('microsoft'), link}), NativeAuthError);
  for (const value of [null, [], 'text', {}]) assert.throws(() => validateNativeInput(value), NativeAuthError);
  validateNativeInput({...input(), code: 'c'.repeat(2048), codeVerifier: 'v'.repeat(128), nonce: 'n'.repeat(128)});
});

Deno.test('Google exchange uses form POST, fixed iOS ID/redirect, PKCE, timeout and no secret', async () => {
  const d = await deps(); let calls = 0;
  const original = d.fetch;
  d.fetch = (async (url, options) => {
    calls++;
    assert.equal(url, 'https://oauth2.googleapis.com/token');
    assert.equal(options?.method, 'POST');
    assert.equal(new Headers(options?.headers).get('Content-Type'), 'application/x-www-form-urlencoded');
    assert.ok(options?.signal instanceof AbortSignal);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(options?.body as URLSearchParams)), {
      client_id: iosId, code: proof.code, code_verifier: proof.codeVerifier,
      redirect_uri: 'com.googleusercontent.apps.123456789-testclient:/oauth2redirect', grant_type: 'authorization_code',
    });
    return original(url, options);
  }) as typeof fetch;
  const result = await exchangeNativeSignIn({...input(), redirect_uri: 'https://evil.example', client_id: 'evil'}, d);
  assert.equal(calls, 1);
  assert.deepEqual(result, {provider: 'google', persistent: false, sub: google.sub, name: google.name, email: google.email});
  for (const privateValue of ['id_token', 'access_token', 'refresh_token', 'discard-access', 'discard-refresh', proof.code, proof.codeVerifier, proof.nonce])
    assert.ok(!JSON.stringify(result).includes(privateValue));
});

Deno.test('native Google rejects wrong audience/azp/nonce, unverified email, expiry, issuer and invalid subject', async () => {
  for (const patch of [{aud: GOOGLE_WEB_CLIENT_ID}, {azp: GOOGLE_WEB_CLIENT_ID}, {azp: ['wrong']}, {azp: ''}, {azp: null}, {nonce: 'wrong'},
    {nonce: undefined}, {email_verified: false}, {email_verified: 'true'}, {exp: now - 10}, {exp: undefined},
    {iat: undefined}, {iss: 'https://evil.example'}, {sub: 'not-a-google-sub'}, {sub: ''}])
    await rejectsAuth(async () => exchangeNativeSignIn(input(), await deps({...google, ...patch})));
});

Deno.test('web Google verifier stays web-only, with the same azp and verified-email rules', async () => {
  const web = {...google, aud: GOOGLE_WEB_CLIENT_ID, azp: GOOGLE_WEB_CLIENT_ID};
  assert.equal((await verifyGoogleIdentity(await sign(web), verify)).sub, web.sub);
  await assert.rejects(() => sign(google).then(token => verifyGoogleIdentity(token, verify)));
  for (const patch of [{azp: iosId}, {email_verified: false}, {iss: 'https://evil.example'}, {exp: now - 10}])
    await assert.rejects(() => sign({...web, ...patch}).then(token => verifyGoogleIdentity(token, verify)));
});

Deno.test('Microsoft exchange keeps fixed consumers endpoint, redirect and scope', async () => {
  const d = await deps(microsoft); const original = d.fetch;
  d.fetch = (async (url, options) => {
    assert.equal(url, 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(options?.body as URLSearchParams)), {
      client_id: MICROSOFT_CLIENT_ID, code: proof.code, code_verifier: proof.codeVerifier,
      redirect_uri: MICROSOFT_REDIRECT, grant_type: 'authorization_code', scope: 'openid profile email',
    });
    return original(url, options);
  }) as typeof fetch;
  assert.equal((await exchangeNativeSignIn(input('microsoft'), d)).sub, microsoft.sub);
});

Deno.test('Microsoft rejects wrong tid/audience/issuer/nonce, expiry and subject length', async () => {
  for (const patch of [{tid: 'wrong'}, {tid: undefined}, {aud: iosId}, {iss: 'https://evil.example'},
    {nonce: 'wrong'}, {nonce: undefined}, {exp: now - 10}, {exp: undefined}, {iat: undefined}, {sub: 's'.repeat(256)}, {sub: ''}])
    await rejectsAuth(async () => exchangeNativeSignIn(input('microsoft'), await deps({...microsoft, ...patch})));
});

Deno.test('linking verifies Microsoft then Google with distinct proofs and returns only identity fields', async () => {
  const link = {...proof, code: 'second-code', nonce: 'g'.repeat(32)};
  const d = await deps(microsoft); const providers: string[] = [];
  const msToken = await sign(microsoft), gToken = await sign({...google, nonce: link.nonce});
  d.fetch = (async (url, options) => {
    const ms = String(url).includes('microsoft');
    providers.push(ms ? 'microsoft' : 'google');
    const body = new URLSearchParams(options?.body as URLSearchParams);
    assert.equal(body.get('code'), ms ? proof.code : link.code);
    return Response.json({id_token: ms ? msToken : gToken, access_token: 'discard'});
  }) as typeof fetch;
  const result = await exchangeNativeSignIn({...input('microsoft'), link}, d);
  assert.deepEqual(providers, ['microsoft', 'google']);
  assert.deepEqual(result, {provider: 'microsoft', persistent: false, sub: microsoft.sub,
    name: microsoft.name, email: microsoft.email, googleSub: google.sub, googleEmail: google.email});
  await rejectsAuth(() => exchangeNativeSignIn({...input('microsoft'), link: {...link, nonce: 'bad'.repeat(8)}}, d));
});

Deno.test('missing or invalid Google registration fails before consuming any code, including linking', async () => {
  for (const client of [undefined, '', 'web', 'https://evil.example', iosId + '\n', '123_UPPER.apps.googleusercontent.com']) {
    const d = {...await deps(), googleIosClientId: client, fetch: (() => {throw Error('must not fetch');}) as typeof fetch};
    await rejectsAuth(() => exchangeNativeSignIn(input(), d), 503);
    await rejectsAuth(() => exchangeNativeSignIn({...input('microsoft'), link: proof}, d), 503);
  }
  assert.equal((await exchangeNativeSignIn(input('microsoft'), {...await deps(microsoft), googleIosClientId: undefined})).provider, 'microsoft');
});

Deno.test('provider failures never disclose response details, raw errors or tokens', async () => {
  for (const fetcher of [() => Promise.reject(Error('provider-private-detail')),
    () => Promise.resolve(Response.json({error_description: 'provider-private-detail'}, {status: 400})),
    () => Promise.resolve(new Response('not json'))]) {
    await rejectsAuth(async () => exchangeNativeSignIn(input(), {...await deps(), fetch: fetcher as typeof fetch}), 502);
  }
  const d = await deps();
  await rejectsAuth(() => exchangeNativeSignIn(input(), {...d, verifyGoogle: () => Promise.reject(Error('private-token'))}));
  await rejectsAuth(() => exchangeNativeSignIn(input(), {...d, fetch: (() => Promise.resolve(Response.json({access_token: 'discard'}))) as typeof fetch}));
  await rejectsAuth(() => exchangeNativeSignIn(input(), {...d, fetch: (() => Promise.resolve(Response.json({id_token: 'invalid.signature.token'}))) as typeof fetch}));
});

Deno.test('signature verifier receives RS256 and all required claims; signature tampering is rejected', async () => {
  const d = await deps();
  d.verifyGoogle = async (token, options) => {
    assert.deepEqual(options.algorithms, ['RS256']);
    assert.deepEqual(options.requiredClaims, ['sub', 'exp', 'iat']);
    assert.equal(options.audience, iosId);
    return verify(token, options);
  };
  await exchangeNativeSignIn(input(), d);
  const other = await generateKeyPair('RS256');
  const tampered = await new SignJWT(google).setProtectedHeader({alg: 'RS256'}).sign(other.privateKey);
  d.fetch = (() => Promise.resolve(Response.json({id_token: tampered}))) as typeof fetch;
  await rejectsAuth(() => exchangeNativeSignIn(input(), d));
});

Deno.test('meal-planner handler: exact CORS on all paths, native-only action, session hashes/expiry and existing link RPC', async t => {
  const originalFetch = globalThis.fetch, originalServe = Deno.serve, originalEnv = Deno.env.get;
  const host = globalThis as typeof globalThis & {EdgeRuntime?: {waitUntil(task: Promise<unknown>): void}};
  const originalRuntime = host.EdgeRuntime;
  const background: Promise<unknown>[] = [];
  let profileOutage: Promise<void> | undefined;
  const originalConsole = {log: console.log, warn: console.warn, error: console.error, debug: console.debug};
  const env: Record<string, string> = {SUPABASE_URL: 'https://synthetic.invalid', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-key',
    GOOGLE_IOS_CLIENT_ID: iosId};
  const inserts: Record<string, unknown>[] = [], profiles: Record<string, unknown>[] = [], rpcs: Record<string, unknown>[] = [];
  const identityUpdates: {actor:string; session_digest?:string; payload: {hash?:string; url?:string; linkedMicrosoft?:string}}[] = [];
  const verifiedPicture = 'https://lh3.googleusercontent.com/test-picture';
  const deletions: URL[] = [], logs: unknown[][] = [], exchanges: string[] = [];
  let handler: (req: Request) => Promise<Response>, linked = false, badIdentity = false, endpointFailure = false;
  let linkFailure: 'conflict' | 'rpc' | null = null, insertFailure = false;
  const conflict = 'That Google account is already linked elsewhere.';
  const jwk = {...await exportJWK(publicKey), alg: 'RS256', use: 'sig'};
  host.EdgeRuntime = {waitUntil(task) { background.push(task); }};
  Deno.env.get = key => env[key];
  Deno.serve = ((h: typeof handler) => {handler = h; return {};}) as typeof Deno.serve;
  for (const key of ['log', 'warn', 'error', 'debug'] as const) console[key] = (...args) => {logs.push(args);};
  globalThis.fetch = (async (target, init = {}) => {
    const url = new URL(String(target));
    if (url.href === 'https://oauth2.googleapis.com/token' || url.pathname.endsWith('/oauth2/v2.0/token')) {
      exchanges.push(url.hostname);
      if (endpointFailure) return Response.json({error_description: 'private-provider-error'}, {status: 400});
      const ms = url.hostname === 'login.microsoftonline.com';
      const claims = ms ? microsoft : {...google, picture: verifiedPicture};
      return Response.json({id_token: await sign({...claims, ...(badIdentity ? {nonce: 'wrong'} : {})}),
        access_token: 'private-provider-access', refresh_token: 'private-provider-refresh'});
    }
    if (url.hostname === 'www.googleapis.com' || url.pathname.endsWith('/discovery/v2.0/keys'))
      return Response.json({keys: [jwk]});
    assert.equal(url.origin, 'https://synthetic.invalid', 'All requests must be synthetic');
    if (url.pathname.endsWith('/meal_remembered_sessions')) {
      if (init.method === 'POST') {
        inserts.push(JSON.parse(init.body as string));
        return insertFailure ? Response.json({code: 'XX000', message: 'private-database-detail'}, {status: 500})
          : Response.json(null, {status: 201});
      }
      if (init.method === 'DELETE') {deletions.push(url); return Response.json(null);}
      const saved = inserts.at(-1)!;
      return Response.json({account: saved.account, display_name: saved.display_name, microsoft: saved.microsoft});
    }
    if (url.pathname.endsWith('/meal_calendar_profiles')) {profiles.push(JSON.parse(init.body as string)); return Response.json(null);}
    if (url.pathname.endsWith('/meal_microsoft_links')) return Response.json(linked ? {google_sub: google.sub} : null);
    if (url.pathname.endsWith('/rpc/meal_profile_action')) {
      identityUpdates.push(JSON.parse(init.body as string));
      if (profileOutage) {
        await profileOutage;
        return Response.json({code:'42501', message:'private-database-detail'}, {status:403});
      }
      return Response.json({ok:true});
    }
    if (url.pathname.endsWith('/rpc/meal_microsoft_action')) {
      rpcs.push(JSON.parse(init.body as string));
      if (linkFailure === 'conflict') return Response.json({error: conflict});
      if (linkFailure === 'rpc') return Response.json({code: 'XX000', message: 'private-database-detail',
        details: microsoft.sub + google.email + proof.code}, {status: 500});
      linked = true; return Response.json({ok: true});
    }
    throw Error('Unexpected synthetic database call');
  }) as typeof fetch;
  async function call(body: unknown, origin: string | null = NATIVE_ORIGIN, method = 'POST', credential = '', provider = '') {
    const response = await handler(new Request('https://synthetic.invalid/functions/v1/meal-planner', {
      method, headers: {...(origin === null ? {} : {origin}), ...(credential ? {authorization: 'Bearer ' + credential} : {}),
        ...(provider ? {'authorization-provider': provider} : {})},
      ...(['POST'].includes(method) ? {body: typeof body === 'string' ? body : JSON.stringify(body)} : {}),
    }));
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), isAllowedOrigin(origin) ? origin : null);
    assert.equal(response.headers.get('Vary'), 'Origin');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const raw = await response.text();
    assert.doesNotMatch(raw, /private-provider|private-database|one-time-code|codeVerifier|id_token|access_token|refresh_token/);
    return {status: response.status, body: raw ? JSON.parse(raw) : null};
  }
  try {
    await import('../supabase/functions/meal-planner/index.ts');
    for (const origin of [WEB_ORIGIN, NATIVE_ORIGIN]) {
      assert.equal((await call(null, origin, 'OPTIONS')).status, 204);
      assert.equal((await call(null, origin, 'GET')).status, 405);
      assert.equal((await call('invalid JSON', origin)).status, 400);
      assert.equal((await call({action: 'list'}, origin)).status, 401);
      assert.equal((await call({action: 'preview', invite: 'bad'}, origin)).status, 404);
      assert.equal((await call({action: 'list', padding: 'p'.repeat(24000)}, origin)).status, 413);
      assert.equal((await call('p'.repeat(512001), origin)).status, 413);
    }
    for (const origin of ['*', 'null', 'capacitor://localhost.evil', 'https://kinhai-collab.github.io.evil.com',
      'http://kinhai-collab.github.io', null]) assert.equal((await call(input(), origin)).status, 403);
    assert.equal((await call(input(), WEB_ORIGIN)).status, 403);
    assert.equal(exchanges.length, 0);
    assert.equal((await call({...input(), persistent: 'false'})).status, 401);
    delete env.GOOGLE_IOS_CLIENT_ID;
    assert.deepEqual(await call(input()), {status: 503, body: {error: "Google sign-in for the app isn't set up yet."}});
    env.GOOGLE_IOS_CLIENT_ID = iosId;
    badIdentity = true;
    assert.deepEqual(await call(input()), {status: 401, body: {error: "Sign-in didn't finish. Try again."}});
    assert.equal(inserts.length, 0); badIdentity = false;
    endpointFailure = true;
    assert.equal((await call(input())).status, 502); endpointFailure = false;

    for (const persistent of [false, true]) {
      const start = Date.now();
      const result = await call({...input(), persistent});
      assert.equal(result.status, 200); assert.equal(result.body.provider, 'google');
      assert.deepEqual(Object.keys(result.body).sort(), ['provider', 'token']);
      assert.match(result.body.token, /^nocturne_[a-f0-9]{64}$/);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(result.body.token));
      const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
      const saved = inserts.at(-1)!;
      assert.deepEqual(Object.keys(saved).sort(), ['account', 'display_name', 'expires_at', 'microsoft', 'token_hash']);
      assert.equal(saved.token_hash, hash); assert.equal(saved.account, google.sub); assert.equal(saved.microsoft, false);
      assert.equal(saved.display_name, google.name);
      const expiry = Date.parse(saved.expires_at as string), duration = (persistent ? 30 : 1) * 86400000;
      assert.ok(expiry >= start + duration && expiry <= Date.now() + duration);
      assert.equal(profiles.at(-1)!.account, google.sub); assert.equal(profiles.at(-1)!.email, google.email);
      await Promise.all(background.splice(0));
      assert.equal(identityUpdates.at(-1)?.actor, google.sub);
      assert.equal(identityUpdates.at(-1)?.session_digest, hash);
      assert.equal(identityUpdates.at(-1)?.payload.url, verifiedPicture);
      assert.match(identityUpdates.at(-1)!.payload.hash!, /^[a-f0-9]{64}$/);
      assert.ok(deletions.at(-1)!.searchParams.get('expires_at')?.startsWith('lt.'));
      assert.deepEqual(await call({action: 'signout'}, NATIVE_ORIGIN, 'POST', result.body.token), {status: 200, body: {ok: true}});
      assert.equal(deletions.at(-1)!.searchParams.get('token_hash'), 'eq.' + hash);
    }
    const linkedResult = await call({...input('microsoft'), link: proof});
    assert.equal(linkedResult.status, 200); assert.equal(linkedResult.body.provider, 'microsoft');
    assert.deepEqual(rpcs, [{ms_sub: microsoft.sub, actor_name: microsoft.name, operation: 'link', payload: {}, verified_google_sub: google.sub}]);
    assert.equal(inserts.at(-1)!.account, microsoft.sub); assert.equal(inserts.at(-1)!.microsoft, true);
    assert.equal(profiles.at(-1)!.account, 'microsoft:' + microsoft.sub);
    assert.equal((await call(input('microsoft'))).status, 200);
    assert.equal(profiles.at(-1)!.account, google.sub, 'Linked Microsoft uses the same canonical account as the website');

    const sessionCount = inserts.length, deletionCount = deletions.length;
    for (const failure of ['conflict', 'rpc'] as const) {
      linkFailure = failure;
      assert.deepEqual(await call({...input('microsoft'), link: proof}), failure === 'conflict'
        ? {status: 409, body: {error: conflict}}
        : {status: 503, body: {error: 'The meal planner could not save or load this request. Please retry.'}});
      assert.equal(inserts.length, sessionCount, 'Failed linking must never attempt to mint a session');
      assert.equal(deletions.length, deletionCount, 'Failed linking must never clean up sessions');
    }
    linkFailure = null;
    assert.deepEqual(logs, [['Planner database operation failed', 'native-link', 'XX000']]);

    // Normal website bearer verification must never accept the iOS audience.
    assert.equal((await call({action: 'remember'}, WEB_ORIGIN, 'POST', await sign(google))).status, 401);
    const web = await sign({...google, aud: GOOGLE_WEB_CLIENT_ID, azp: GOOGLE_WEB_CLIENT_ID});
    for (const persistent of [false, true, undefined]) {
      const start = Date.now(), beforeCleanup = deletions.length;
      const result = await call({action: 'remember', ...(persistent === undefined ? {} : {persistent})}, WEB_ORIGIN, 'POST', web);
      assert.equal(result.status, 200); assert.deepEqual(Object.keys(result.body), ['token']);
      assert.match(result.body.token, /^nocturne_[a-f0-9]{64}$/);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(result.body.token));
      const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
      const saved = inserts.at(-1)!;
      assert.deepEqual(Object.keys(saved).sort(), ['account', 'display_name', 'expires_at', 'microsoft', 'token_hash']);
      assert.equal(saved.token_hash, hash); assert.equal(saved.account, google.sub);
      await Promise.all(background.splice(0));
      assert.equal(identityUpdates.at(-1)?.session_digest, hash);
      assert.equal(saved.display_name, google.name); assert.equal(saved.microsoft, false);
      const expiry = Date.parse(saved.expires_at as string), duration = (persistent === false ? 1 : 30) * 86400000;
      assert.ok(expiry >= start + duration && expiry <= Date.now() + duration);
      assert.equal(deletions.length, beforeCleanup + 1);
      const cutoff = deletions.at(-1)!.searchParams.get('expires_at')!;
      assert.ok(cutoff.startsWith('lt.'));
      assert.ok(Date.parse(cutoff.slice(3)) >= start && Date.parse(cutoff.slice(3)) <= Date.now());
    }
    await t.step('sign-in, remember and link finish while the profile RPC is stalled and later returns an error', async () => {
      await Promise.all(background.splice(0));
      const before = identityUpdates.length, held = Promise.withResolvers<void>();
      profileOutage = held.promise;
      let timedOut = false;
      const watchdog = setTimeout(() => { timedOut = true; held.resolve(); }, 5000);
      try {
        const native = await call(input());
        assert.equal(native.status, 200);
        assert.match(native.body.token, /^nocturne_[a-f0-9]{64}$/);
        const remembered = await call({action:'remember'}, WEB_ORIGIN, 'POST', web);
        assert.equal(remembered.status, 200);
        assert.match(remembered.body.token, /^nocturne_[a-f0-9]{64}$/);
        const linked = await call({action:'link', googleCredential:web}, WEB_ORIGIN, 'POST', await sign(microsoft), 'microsoft');
        assert.deepEqual(linked, {status:200, body:{ok:true}});
        assert.equal(timedOut, false, 'Authentication waited for the held profile RPC');
        assert.equal(background.length, 3);
      } finally {
        clearTimeout(watchdog);
        held.resolve();
        await Promise.all(background.splice(0));
        profileOutage = undefined;
      }
      assert.equal(identityUpdates.length - before, 3);
      const capture = identityUpdates.slice(before).find(update => update.payload.linkedMicrosoft === microsoft.sub);
      assert.equal(capture?.actor, google.sub);
      assert.equal(capture?.session_digest, undefined);
    });
    insertFailure = true;
    const beforeCleanup = deletions.length;
    assert.deepEqual(await call({action: 'remember'}, WEB_ORIGIN, 'POST', web),
      {status: 503, body: {error: 'Could not save your sign-in on this browser.'}});
    assert.equal(deletions.length, beforeCleanup, 'Failed session insertion must not run cleanup');
    assert.deepEqual(logs, [['Planner database operation failed', 'native-link', 'XX000']]);
  } finally {
    if (originalRuntime) host.EdgeRuntime = originalRuntime;
    else delete host.EdgeRuntime;
    globalThis.fetch = originalFetch; Deno.serve = originalServe; Deno.env.get = originalEnv;
    Object.assign(console, originalConsole);
  }
});
