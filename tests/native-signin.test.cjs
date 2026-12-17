'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {webcrypto, createHash} = require('node:crypto');
const source = fs.readFileSync(require.resolve('../native/ios-auth.js'), 'utf8');
const planner = fs.readFileSync(require.resolve('../planner.js'), 'utf8');
const token = 'nocturne_' + 'a'.repeat(64);
const iosId = '123456789-testclient.apps.googleusercontent.com';
const storage = () => {
  const values = new Map(), writes = [];
  return {values, writes, getItem: key => values.get(key) || null,
    setItem: (key, value) => {writes.push([key, value]); values.set(key, value);},
    removeItem: key => values.delete(key)};
};
function harness({native = true, config = {}, plugin, fetcher} = {}) {
  const starts = [], requests = [], localStorage = storage(), sessionStorage = storage();
  const window = {POLL_CONFIG: {endpoint: 'https://backend.example/functions/v1/'},
    ENKAI_NATIVE_CONFIG: {googleIosClientId: iosId, microsoftClientId: 'f3b49437-bb05-4ea3-a4cb-9925ea767320',
      microsoftRedirectUri: 'msauth.com.kinhai.enkai.beta://auth', ...config}};
  window.Capacitor = {isNativePlatform: () => native, Plugins: {EnkaiAuth: {start: async args => {
    starts.push(args);
    if (plugin) return plugin(args, starts.length);
    const url = new URL(args.url), callback = new URL(url.searchParams.get('redirect_uri'));
    callback.search = new URLSearchParams({state: url.searchParams.get('state'), code: 'one-time-code'});
    return {url: callback.href};
  }}}};
  const context = vm.createContext({window, localStorage, sessionStorage, URL, URLSearchParams,
    crypto: webcrypto, TextEncoder, btoa: value => Buffer.from(value, 'binary').toString('base64'),
    console: new Proxy({}, {get: () => () => assert.fail('OAuth flow must never log')}),
    fetch: async (url, options) => {
      requests.push({url, options, body: JSON.parse(options.body)});
      if (fetcher) return fetcher(url, options);
      return {ok: true, json: async () => ({token, provider: JSON.parse(options.body).provider})};
    }});
  vm.runInContext(source, context);
  return {window, context, starts, requests, localStorage, sessionStorage};
}
function plannerHarness(h = harness()) {
  const notices = [], effects = [], panel = {open: true, innerHTML: 'sign-in panel', close() {this.open = false;},
    querySelector: selector => selector.includes('remember') ? panel.remember : null};
  Object.assign(h.context, {panel, notices, effects, state:{meals:[]}, show: (title, html) => {
    panel.title = title; panel.innerHTML = html;
    const input = html.match(/<input\b[^>]*data-(?:google-remember|remember-me)\b[^>]*>/)?.[0];
    panel.remember = input ? {checked: /\bchecked\b/.test(input)} : null;
  },
    message: text => notices.push(text), clearSocialData: () => effects.push('clearSocialData'),
    clearAccountPlaceLists: () => effects.push('clearAccountPlaceLists'), render: () => effects.push('render'),
    refresh: async () => effects.push('refresh'), loadAccountPlaceLists: async () => effects.push('loadAccountPlaceLists'),
    loadSocialInvitations: () => effects.push('loadSocialInvitations'), startNotifications: () => effects.push('startNotifications'),
    finishSignIn: async () => effects.push('finishSignIn')});
  vm.runInContext(`let provider='google', credential='', signingIn=false, invite=null, microsoftClient;
    const rememberedSessionKey='nocturne-planner-session', tabSessionKey='enkai-tab-session';
    ${planner.slice(planner.indexOf('const rememberSelected'), planner.indexOf('let provider ='))}
    ${planner.slice(planner.indexOf('function savedSession()'), planner.indexOf('async function restoreSession()'))}
    ${planner.slice(planner.indexOf('async function getMicrosoftClient()'), planner.indexOf('const escape ='))}`, h.context);
  return {...h, notices, effects, panel, run: code => vm.runInContext(code, h.context)};
}

test('both authorize URLs have exact parameters, fresh random state/nonce and correct S256 PKCE', async () => {
  const seen = new Set();
  for (const provider of ['google', 'microsoft']) {
    const h = harness();
    assert.deepEqual(JSON.parse(JSON.stringify(await h.window.EnkaiNativeApp.signIn(provider, {persistent: true}))), {token, provider});
    const auth = new URL(h.starts[0].url), request = h.requests[0];
    assert.equal(auth.origin, provider === 'google' ? 'https://accounts.google.com' : 'https://login.microsoftonline.com');
    assert.equal(auth.pathname, provider === 'google' ? '/o/oauth2/v2/auth' : '/consumers/oauth2/v2.0/authorize');
    const params = Object.fromEntries(auth.searchParams);
    assert.deepEqual(Object.keys(params).sort(), ['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'nonce',
      'code_challenge', 'code_challenge_method', 'prompt', ...(provider === 'microsoft' ? ['response_mode'] : [])].sort());
    assert.equal(params.client_id, provider === 'google' ? iosId : h.window.ENKAI_NATIVE_CONFIG.microsoftClientId);
    assert.equal(params.redirect_uri, provider === 'google' ? 'com.googleusercontent.apps.123456789-testclient:/oauth2redirect'
      : 'msauth.com.kinhai.enkai.beta://auth');
    assert.equal(h.starts[0].callbackScheme, new URL(params.redirect_uri).protocol.slice(0, -1));
    assert.equal(params.response_type, 'code'); assert.equal(params.prompt, 'select_account');
    assert.equal(params.scope, provider === 'google' ? 'openid email profile' : 'openid profile email');
    assert.equal(params.code_challenge_method, 'S256');
    if (provider === 'microsoft') assert.equal(params.response_mode, 'query');
    for (const value of [request.body.codeVerifier, params.state, params.nonce]) {
      assert.match(value, /^[A-Za-z0-9._~-]{43,128}$/); assert.ok(!seen.has(value)); seen.add(value);
    }
    assert.equal(params.code_challenge, createHash('sha256').update(request.body.codeVerifier).digest('base64url'));
    assert.equal(request.body.nonce, params.nonce);
    assert.equal(request.url, 'https://backend.example/functions/v1/meal-planner');
    assert.deepEqual(JSON.parse(JSON.stringify(request.options.headers)), {'Content-Type': 'application/json'});
    assert.equal(request.body.action, 'native-signin'); assert.equal(request.body.persistent, true);
    assert.equal(request.body.code, 'one-time-code');
    assert.equal(h.localStorage.writes.length + h.sessionStorage.writes.length, 0);
  }
});

test('callback state, scheme, destination, provider errors and missing/duplicate code fail safely', async () => {
  for (const mutate of [u => u.searchParams.set('state', 'wrong'), u => {u.protocol = 'evil:';},
    u => {u.pathname = '/other';}, u => u.searchParams.set('error', 'raw-provider-error'),
    u => u.searchParams.delete('code'), u => u.searchParams.append('code', 'another'),
    u => u.searchParams.append('state', 'another'), u => {u.hash = '#private';}]) {
    const h = harness({plugin: ({url}) => {
      const auth = new URL(url), callback = new URL(auth.searchParams.get('redirect_uri'));
      callback.search = new URLSearchParams({state: auth.searchParams.get('state'), code: 'one-time-code'});
      mutate(callback); return {url: callback.href};
    }});
    await assert.rejects(() => h.window.EnkaiNativeApp.signIn('google'), error =>
      error.code === 'failed' && error.message === "Google sign-in didn't finish. Try again.");
    assert.equal(h.requests.length, 0); assert.equal(h.localStorage.writes.length + h.sessionStorage.writes.length, 0);
  }
});

test('cancel changes nothing and displays no message; provider failures use friendly text', async () => {
  for (const code of ['cancelled', 'failed']) {
    const h = plannerHarness(harness({plugin: () => {throw {code, message: 'raw-provider-detail'};}}));
    await h.run('startSignIn()');
    assert.equal(h.panel.innerHTML, 'sign-in panel'); assert.equal(h.panel.open, true);
    assert.deepEqual(h.notices, code === 'cancelled' ? [] : ["Google sign-in didn't finish. Try again."]);
    assert.equal(h.run('credential'), ''); assert.equal(h.effects.length, 0);
    assert.equal(h.localStorage.writes.length + h.sessionStorage.writes.length, 0);
  }
  const h = harness({plugin: () => {throw Error('raw');}});
  await assert.rejects(() => h.window.EnkaiNativeApp.signIn('microsoft'), {message: "Outlook sign-in didn't finish. Try again."});
});

test('unconfigured Google is friendly and never opens the system sheet', async () => {
  const h = plannerHarness(harness({config: {googleIosClientId: ''}}));
  await h.run('startSignIn()');
  assert.deepEqual(h.notices, ["Google sign-in for the app isn't set up yet. Use Outlook for now."]);
  assert.equal(h.starts.length, 0); assert.equal(h.requests.length, 0);
});

test('planner stores only the Enkai session with website keys/shape in the selected storage', async () => {
  for (const persistent of [true, false]) {
    const h = plannerHarness();
    h.localStorage.values.set('nocturne-planner-session', 'old'); h.sessionStorage.values.set('enkai-tab-session', 'old');
    await h.run(`nativeSignIn('microsoft', ${persistent})`);
    const chosen = persistent ? h.localStorage : h.sessionStorage, other = persistent ? h.sessionStorage : h.localStorage;
    assert.deepEqual(chosen.writes, [[persistent ? 'nocturne-planner-session' : 'enkai-tab-session',
      JSON.stringify({token, provider: 'microsoft', persistent})]]);
    assert.equal(other.values.size, 0); assert.equal(other.writes.length, 0);
    assert.equal(h.run('credential'), token); assert.equal(h.run('provider'), 'microsoft');
    assert.deepEqual(h.effects, ['clearSocialData', 'finishSignIn']);
  }
});

test('both native sign-in buttons use the initially checked or manually unchecked remember choice', async () => {
  for (const start of ['startSignIn()', 'startMicrosoft(false)']) {
    for (const persistent of [true, false]) {
      const h = plannerHarness();
      h.run('chooseSignIn()');
      assert.equal(h.panel.remember.checked, true);
      if (!persistent) h.panel.remember.checked = false;
      await h.run(start);
      assert.equal(h.requests[0].body.persistent, persistent);
      assert.equal(h.run('savedSession().persistent'), persistent);
    }
  }
});

test('both web Google checkboxes default to checked and use the selection at sign-in', async () => {
  for (const start of ['chooseSignIn()', 'startSignIn()']) {
    for (const persistent of [true, false]) {
      const h = plannerHarness(harness({native: false}));
      let callback;
      h.window.google = {accounts: {id: {initialize: config => {callback = config.callback;}, renderButton() {}}}};
      Object.assign(h.context, {google: h.window.google, document: {querySelector: () => null},
        api: async (action, payload) => {
          assert.equal(action, 'remember');
          assert.equal(payload.persistent, persistent);
          return {token};
        }});
      await h.run(start);
      assert.equal(h.panel.remember.checked, true);
      if (!persistent) h.panel.remember.checked = false;
      await callback({credential: 'provider-token'});
      assert.equal(h.run('savedSession().persistent'), persistent);
    }
  }
});

test('linking uses Microsoft then Google proofs in one request and refreshes account data', async () => {
  const h = plannerHarness();
  await h.run('startMicrosoft(true)');
  assert.equal(h.starts.length, 2); assert.equal(h.requests.length, 1);
  assert.equal(new URL(h.starts[0].url).hostname, 'login.microsoftonline.com');
  assert.equal(new URL(h.starts[1].url).hostname, 'accounts.google.com');
  const body = h.requests[0].body;
  assert.equal(body.provider, 'microsoft'); assert.ok(body.link); assert.notEqual(body.nonce, body.link.nonce);
  assert.notEqual(body.codeVerifier, body.link.codeVerifier);
  assert.deepEqual(h.effects, ['clearSocialData', 'clearAccountPlaceLists', 'render', 'refresh', 'loadAccountPlaceLists',
    'loadSocialInvitations', 'startNotifications']);
  assert.deepEqual(h.notices, ['Accounts linked. Both sign-in methods now open the same planner.']);
  assert.equal(h.panel.open, false);
});

test('native Microsoft invite authorization passes a login hint without requesting the account picker', async () => {
  const h = harness();
  await h.window.EnkaiNativeApp.signIn('microsoft', {persistent:true, openingInvite:true, loginHint:'rae@example.test'});
  const request = new URL(h.starts[0].url).searchParams;
  assert.equal(request.has('prompt'), false);
  assert.equal(request.get('login_hint'), 'rae@example.test');
  assert.equal(h.requests[0].body.persistent, true);
});

test('cancelling either linking sheet preserves the signed-in account and sends no codes', async () => {
  for (const cancelAt of [1, 2]) {
    const h = plannerHarness(harness({plugin: ({url}, count) => {
      if (count === cancelAt) throw {code: 'cancelled'};
      const auth = new URL(url), callback = new URL(auth.searchParams.get('redirect_uri'));
      callback.search = new URLSearchParams({state: auth.searchParams.get('state'), code: 'one-time-code'});
      return {url: callback.href};
    }}));
    h.run(`credential='old-session'; provider='microsoft'`);
    await h.run('startMicrosoft(true)');
    assert.equal(h.run('credential'), 'old-session'); assert.equal(h.run('provider'), 'microsoft');
    assert.equal(h.requests.length, 0); assert.deepEqual(h.notices, []); assert.deepEqual(h.effects, []);
  }
});

test('409/503 errors up to 200 characters reach the app with code failed', async () => {
  for (const status of [409, 503]) {
    for (const message of ['That Google account is already linked elsewhere.', 'x'.repeat(200)]) {
      const h = harness({fetcher: () => ({ok: false, status, json: async () => ({error: message})})});
      await assert.rejects(() => h.window.EnkaiNativeApp.signIn('microsoft', {linking: true}),
        error => error.code === 'failed' && error.message === message);
    }
  }
});

test('failed link preserves both stored sessions, current identity and planner without clearing or refreshing', async () => {
  for (const status of [409, 503]) {
    for (const persistent of [false, true]) {
      const message = status === 409 ? 'That Google account is already linked elsewhere.'
        : 'The meal planner could not save or load this request. Please retry.';
      const h = plannerHarness(harness({fetcher: () => ({ok: false, status, json: async () => ({error: message})})}));
      h.run(`credential='old-session'; provider='google';
        let state={meals:[{id:'old-meal'}]}, view='dashboard', activeMeal='old-meal';`);
      h.localStorage.values.set('nocturne-planner-session', JSON.stringify({token: 'old-remembered', provider: 'google', persistent: true}));
      h.sessionStorage.values.set('enkai-tab-session', JSON.stringify({token: 'old-session', provider: 'google', persistent: false}));
      const stored = [Array.from(h.localStorage.values), Array.from(h.sessionStorage.values)];
      const oldState = h.run('state');
      await h.run(`nativeSignIn('microsoft', ${persistent}, true)`);
      assert.equal(h.requests.length, 1); assert.equal(h.starts.length, 2);
      assert.equal(h.run('credential'), 'old-session'); assert.equal(h.run('provider'), 'google');
      assert.equal(h.run('state'), oldState); assert.equal(h.run('JSON.stringify(state)'), '{"meals":[{"id":"old-meal"}]}');
      assert.equal(h.run('view'), 'dashboard'); assert.equal(h.run('activeMeal'), 'old-meal');
      assert.deepEqual([Array.from(h.localStorage.values), Array.from(h.sessionStorage.values)], stored);
      assert.equal(h.localStorage.writes.length + h.sessionStorage.writes.length, 0);
      assert.deepEqual(h.effects, []); assert.deepEqual(h.notices, [message]);
      assert.equal(h.panel.open, true); assert.equal(h.panel.innerHTML, 'sign-in panel');
      assert.equal(h.run('signingIn'), false);
    }
  }
});

test('other statuses, non-string and overlong backend errors keep the generic friendly message', async () => {
  for (const [status, error] of [[401, 'private-provider-detail'], [502, 'private-provider-detail'],
    [409, 'x'.repeat(201)], [503, 'x'.repeat(201)], [409, {message: 'private'}], [503, null]]) {
    const h = harness({fetcher: () => ({ok: false, status, json: async () => ({error})})});
    await assert.rejects(() => h.window.EnkaiNativeApp.signIn('microsoft'),
      failure => failure.code === 'failed' && failure.message === "Outlook sign-in didn't finish. Try again.");
  }
});

test('native sign-in panel never loads GSI/MSAL, and Microsoft resume/client guards return early', async () => {
  const h = plannerHarness();
  Object.defineProperty(h.window, 'google', {get: () => assert.fail('GSI must not be touched')});
  h.run('chooseSignIn()');
  assert.equal(h.panel.title, 'Sign in to Enkai');
  for (const text of ['New to Enkai? No separate sign-up needed.', 'Continue with Google', 'Continue with Outlook / Microsoft',
    'Keep me signed in for 30 days', 'privacy.html']) assert.ok(h.panel.innerHTML.includes(text));
  assert.doesNotMatch(h.panel.innerHTML, /planner-google|Loading Google/);
  assert.equal(h.starts.length, 0);
  await h.run('getMicrosoftClient()'); await h.run('resumeMicrosoft()');
  await h.run('startSignIn()'); assert.equal(h.starts.length, 1);
});

test('native signout revokes the saved session, clears both stores and never touches GSI/MSAL', async () => {
  const h = plannerHarness();
  const actions = [];
  Object.assign(h.context, {api: async action => actions.push(action), state: {meals: []}, calendarChecks: new Map(),
    agentChecks: new Map(), hostChoices: new Map(), planDraftKey: 'draft', responseDraftKey: 'response'});
  h.run(`let activeMeal=null, calendarAccount=null, calendarStatusAt=0, view='settings';
    microsoftClient={clearCache(){throw Error('MSAL must not be touched')}};
    ${planner.slice(planner.indexOf('async function signOut()'), planner.indexOf('const rememberSelected'))}`);
  Object.defineProperty(h.window, 'google', {get: () => assert.fail('GSI must not be touched')});
  h.localStorage.values.set('nocturne-planner-session', JSON.stringify({token, provider: 'google', persistent: true}));
  h.sessionStorage.values.set('enkai-tab-session', JSON.stringify({token, provider: 'google', persistent: false}));
  await h.run('signOut()');
  assert.deepEqual(actions, ['signout']); assert.equal(h.run('credential'), '');
  assert.equal(h.localStorage.values.size + h.sessionStorage.values.size, 0);
});

test('backend/network errors and malformed sessions never display raw details or change storage', async () => {
  for (const fetcher of [() => {throw Error('private-network-detail');},
    () => ({ok: false, json: async () => ({error: 'raw-provider-error one-time-code'})}),
    () => ({ok: true, json: async () => ({token: 'provider-token', provider: 'google'})})]) {
    const h = plannerHarness(harness({fetcher})); await h.run('startSignIn()');
    assert.deepEqual(h.notices, ["Google sign-in didn't finish. Try again."]);
    assert.equal(h.localStorage.writes.length + h.sessionStorage.writes.length, 0);
  }
});

test('concurrent authentication is refused and a later attempt can start after cancellation', async () => {
  let reject;
  const h = harness({plugin: () => new Promise((resolve, fail) => {reject = fail;})});
  const first = h.window.EnkaiNativeApp.signIn('microsoft');
  // Wait until the asynchronous PKCE digest has reached the fake plugin.
  while (!reject) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(() => h.window.EnkaiNativeApp.signIn('google'), {code: 'failed'});
  reject({code: 'cancelled'}); await assert.rejects(() => first, {code: 'cancelled'});
  const second = h.window.EnkaiNativeApp.signIn('microsoft');
  while (h.starts.length < 2) await new Promise(resolve => setImmediate(resolve));
  reject({code: 'cancelled'}); await assert.rejects(() => second, {code: 'cancelled'});
});

test('website execution makes no native authentication changes', () => {
  const h = harness({native: false}); assert.equal(h.window.EnkaiNativeApp, undefined);
  vm.runInNewContext(source, {window: {}});
  assert.equal(h.starts.length, 0); assert.equal(h.requests.length, 0);
});
