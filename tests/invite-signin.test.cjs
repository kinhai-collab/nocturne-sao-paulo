'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {plannerPage, storage} = require('./helpers/planner-page.cjs');

const uuid = '11111111-1111-4111-8111-111111111111';
const url = 'https://app.example/planner.html';
const inviteUrl = url + '#invite=' + uuid;
const hintKey = 'enkai-signin-hint';
const localKey = 'nocturne-planner-session';
const tabKey = 'enkai-tab-session';
const flowKey = 'nocturne-microsoft-flow';
const serverToken = 'nocturne_' + 'd'.repeat(64);
const googleEmail = 'rae@example.test';
const googleToken = 'header.' + Buffer.from(JSON.stringify({email:googleEmail})).toString('base64url') + '.signature';
const msAccount = {username:'kel@example.test', homeAccountId:'example.consumer', idTokenClaims:{sub:'local-test'}};
const msResult = {idToken:'test-microsoft-id-token', account:msAccount};
const tick = () => new Promise(resolve => setImmediate(resolve));
const note = /You['’]ll stay signed in on this browser for 30 days\./;
const safari = 'Mozilla/5.0 (iPhone) Version/18.0 Mobile/15E148 Safari/604.1';
const appLink = '<a href="enkai://invite?code=' + Buffer.from(uuid.replaceAll('-',''), 'hex').toString('base64url') + '">Have Enkai Beta? Open in the app</a>';

function reply({action}) {
  const responses = {
    remember:{token:serverToken}, preview:{title:'Garden supper', hostName:'Teo', location:'Toronto'},
    'invitation-member':{}, list:[], 'lists-get':{account:'fixture',lists:[]}, 'invitations-list':[],
  };
  return Response.json(responses[action] ?? {});
}

// Only the provider SDKs are replaced. The page boots, exchanges credentials, restores sessions
// and checks invitation membership through its usual handlers against the in-memory endpoint.
async function openPage(options = {}) {
  const silent = Promise.withResolvers(), callbacks = [], msCalls = [], ordered = [], dialogs = [], nativeCalls = [];
  const localStorage = options.localStorage || storage(), sessionStorage = storage();
  if (options.hint) localStorage.setItem(hintKey, JSON.stringify(options.hint));
  if (options.flow) sessionStorage.setItem(flowKey, JSON.stringify(options.flow));
  const gis = {
    initialize(settings) { callbacks.push(settings); },
    renderButton() {},
    prompt(notify) { ordered.push('google'); gis.notify = notify; },
    cancel() { gis.cancelled = true; },
    disableAutoSelect() { gis.disabled = true; },
  };
  const attempt = (method, request) => {
    ordered.push('microsoft');
    msCalls.push({method,request});
    return silent.promise;
  };
  const msal = {
    async initialize() {},
    getAllAccounts:() => options.accounts || [],
    getActiveAccount:() => null,
    ssoSilent:request => attempt('ssoSilent',request),
    acquireTokenSilent:request => attempt('acquireTokenSilent',request),
    async loginRedirect(request) { msCalls.push({method:'loginRedirect',request}); },
    async handleRedirectPromise() { msCalls.push({method:'handleRedirectPromise'}); return msResult; },
    async clearCache() {},
  };
  const page = await plannerPage(options.reply || reply, {
    url:options.url || inviteUrl, localStorage, sessionStorage, duringBoot:true,
    prepare({window,document,panel}) {
      window.top = options.frame ? {} : window;
      window.AbortController = AbortController;
      window.navigator = {userAgent:safari};
      window.POLL_CONFIG.googleClientId = 'google-fixture';
      window.google = {accounts:{id:gis}};
      window.MsalFixture = class { constructor() { return msal; } };
      if (options.native) window.EnkaiNativeApp = {native:true, async signIn(provider, settings) {
        nativeCalls.push({provider, settings}); return {provider, token:serverToken};
      }};
      const find = document.querySelector;
      document.querySelector = selector => selector === '#planner-google' && panel.innerHTML.includes('planner-google')
        ? {replaceChildren() {}} : find(selector);
      const findInPanel = panel.querySelector;
      panel.querySelector = selector => selector.includes('remember') ? {checked:false} : findInPanel(selector);
      const show = panel.showModal.bind(panel);
      panel.showModal = () => { dialogs.push(panel.innerHTML); show(); };
      options.prepare?.(window);
    },
    stubImports(file, source) {
      if (file === 'planner.js') return source.replace(
        /import\(['"]https:\/\/cdn\.jsdelivr\.net\/npm\/@azure\/msal-browser[^'"]+['"]\)/,
        options.blockMsal ? 'Promise.reject(Error("SDK unavailable"))' : 'Promise.resolve({PublicClientApplication:window.MsalFixture})');
    },
  });
  await tick();
  const failGoogle = (reason = 'isNotDisplayed') => gis.notify({
    isNotDisplayed:() => reason === 'isNotDisplayed',
    isSkippedMoment:() => reason === 'isSkippedMoment',
    isDismissedMoment:() => reason === 'isDismissedMoment',
  });
  const googleSignIn = (auto = false) => {
    const config = callbacks.findLast(settings => Boolean(settings.auto_select) === auto);
    assert.ok(config, 'GIS initialized for ' + (auto ? 'One Tap' : 'the interactive button'));
    return config.callback({credential:googleToken, select_by:auto ? 'auto' : 'btn'});
  };
  return Object.assign(page, {silent, callbacks, ordered, dialogs, gis, msCalls, nativeCalls, failGoogle, googleSignIn});
}

function assertSession(page, provider, persistent, expected = serverToken) {
  const [target, key, unused, unusedKey] = persistent ? [page.localStorage, localKey, page.sessionStorage, tabKey]
    : [page.sessionStorage, tabKey, page.localStorage, localKey];
  assert.deepEqual(JSON.parse(target.getItem(key)), {token:expected,provider,persistent});
  assert.equal(unused.getItem(unusedKey), null);
  assert.equal(page.run('credential'), expected);
}

function assertExchange(page, provider, persistent, credential) {
  const requests = page.requests.filter(call => call.body.action === 'remember');
  assert.deepEqual(requests, [{body:{action:'remember',persistent}, authorization:'Bearer ' + credential}]);
  assertSession(page, provider, persistent);
}

function assertHint(page, provider, email) {
  const hint = JSON.parse(page.localStorage.getItem(hintKey));
  assert.deepEqual(Object.keys(hint).sort(), ['at','hint','provider']);
  assert.equal(hint.provider, provider);
  assert.equal(hint.hint, email);
  assert.ok(Number.isFinite(new Date(hint.at).getTime()));
}

for (const provider of ['microsoft','google']) {
  test('fresh invite opens after silent ' + provider + ' sign-in and persists the server session', async () => {
    const p = await openPage();
    assert.deepEqual([...p.ordered].sort(), ['google','microsoft']);
    assert.equal(p.msCalls[0].method, 'ssoSilent');
    assert.deepEqual(Array.from(p.msCalls[0].request.scopes), ['openid','profile']);
    assert.equal(p.msCalls[0].request.loginHint, undefined);
    assert.equal(p.callbacks[0].client_id, 'google-fixture');
    assert.equal(p.callbacks[0].auto_select, true);
    assert.match(p.root.innerHTML, /Garden supper/);
    assert.match(p.root.innerHTML, /<button[^>]+disabled[^>]*>Checking your sign-in/);
    assert.ok(p.root.innerHTML.includes(appLink));
    assert.equal(p.panel.open, false);
    if (provider === 'microsoft') p.silent.resolve(msResult);
    else await p.googleSignIn(true);
    await tick();
    assertExchange(p, provider, true, provider === 'microsoft' ? msResult.idToken : googleToken);
    assertHint(p, provider, provider === 'microsoft' ? msAccount.username : googleEmail);
    assert.deepEqual(p.dialogs, []);
    assert.ok(p.requests.some(call => call.body.action === 'invitation-member' && call.body.invite === uuid &&
      call.authorization === 'Bearer ' + serverToken));
    assert.match(p.root.innerHTML, /data-action="social-join"[^>]*>Join</);
    if (provider === 'google') {
      p.silent.resolve(msResult);
      await tick();
      assertExchange(p, provider, true, googleToken);
    }
  });
}

test('the hint prioritizes its provider and a cached MSAL account can satisfy the silent request', async () => {
  for (const provider of ['google','microsoft']) {
    const p = await openPage({hint:{provider, hint:msAccount.username, at:Date.now()}, accounts:[msAccount]});
    assert.deepEqual(p.ordered, [provider]);
    if (provider === 'google') { p.failGoogle(); await tick(); }
    const {request} = p.msCalls[0];
    assert.ok(request.account?.username === msAccount.username || request.loginHint === msAccount.username);
    p.silent.resolve(msResult);
    await tick();
    assertExchange(p, 'microsoft', true, msResult.idToken);
  }
});

test('a failed silent invite opens the normal sign-in screen above the signed-out preview without a notice', async () => {
  for (const reason of ['isNotDisplayed','isSkippedMoment','isDismissedMoment']) {
    const p = await openPage();
    p.silent.reject(Error('interaction_required'));
    p.failGoogle(reason);
    await tick();
    assert.equal(p.panel.open, true);
    assert.match(p.panel.innerHTML, /Join this date/);
    assert.match(p.panel.innerHTML, note);
    assert.doesNotMatch(p.panel.innerHTML, /data-remember-me|unavailable|error/i);
    assert.equal(p.notice.textContent || p.dialogNotice.textContent || '', '');
    assert.match(p.root.innerHTML, /Garden supper/);
    assert.match(p.root.innerHTML, /Sign in to join/);
    assert.ok(p.root.innerHTML.includes(appLink));
    assert.equal(p.run('credential'), '');
    assert.equal(p.requests.some(call => call.body.action === 'remember'), false);
  }
});

test('one deadline cancels One Tap and late callbacks cannot replace an interactive sign-in', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'], now:Date.now()});
  const p = await openPage({prepare(window) { Object.assign(window, {Date, setTimeout, clearTimeout}); }});
  t.mock.timers.tick(2999);
  await tick();
  assert.equal(p.panel.open, false);
  t.mock.timers.tick(1001);
  await tick();
  assert.equal(p.gis.cancelled, true);
  assert.match(p.panel.innerHTML, /Join this date/);
  assert.equal(p.notice.textContent || p.dialogNotice.textContent || '', '');
  await p.googleSignIn();
  await tick();
  p.silent.resolve(msResult);
  await p.googleSignIn(true);
  await tick();
  assertExchange(p, 'google', true, googleToken);
  assertHint(p, 'google', googleEmail);
});

test('an overdue silent session exchange cannot sign a visitor in after an interactive Microsoft redirect starts', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'], now:Date.now()});
  const exchange = Promise.withResolvers();
  const p = await openPage({
    prepare(window) { Object.assign(window, {Date, setTimeout, clearTimeout}); },
    reply:body => body.action === 'remember' ? exchange.promise : reply(body),
  });
  p.silent.resolve(msResult);
  await tick();
  assert.ok(p.requests.some(call => call.body.action === 'remember'));
  t.mock.timers.tick(4000);
  await tick();
  assert.match(p.panel.innerHTML, /Join this date/);
  await p.run('startMicrosoft(false)');
  exchange.resolve(Response.json({token:serverToken}));
  await tick();
  assert.equal(p.run('credential'), '');
  assert.equal(p.localStorage.getItem(localKey), null);
  assert.equal(p.localStorage.getItem(hintKey), null);
  assert.equal(p.requests.some(call => call.body.action === 'invitation-member'), false);
});

test('the fallback sheet opens by the deadline even while the public preview is pending', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'], now:Date.now()});
  const preview = Promise.withResolvers();
  const p = await openPage({
    prepare(window) { Object.assign(window, {Date, setTimeout, clearTimeout}); },
    reply:body => body.action === 'preview' ? preview.promise : reply(body),
  });
  assert.ok(p.requests.some(call => call.body.action === 'preview'));
  assert.equal(p.panel.open, false);
  t.mock.timers.tick(3500);
  await tick();
  assert.equal(p.panel.open, true);
  assert.match(p.panel.innerHTML, /Join this date/);
  preview.resolve(reply({action:'preview'}));
  await tick();
  assert.match(p.root.innerHTML, /Garden supper/);
  assert.match(p.root.innerHTML, /Sign in to join/);
  assert.equal(p.dialogs.length, 1);
});

test('GIS finishing after the deadline serves only the interactive button and a blocked loader stays quiet until retry', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'], now:Date.now()});
  for (const blocked of [false,true]) {
    const scripts = [], button = {replaceChildren() {}};
    let google;
    const p = await openPage({blockMsal:true, prepare(window) {
      Object.assign(window, {Date, setTimeout, clearTimeout});
      google = window.google;
      delete window.google;
      const doc = window.document, find = doc.querySelector;
      doc.querySelector = selector => selector === '#planner-google' ? button : find(selector);
      doc.createElement = () => ({remove() {}});
      doc.head = {append:script => scripts.push(script)};
    }});
    t.mock.timers.tick(3500);
    await tick();
    assert.match(p.panel.innerHTML, /Join this date/);
    assert.equal(scripts.length, 1, 'silent and interactive GIS initialization share the pending script');
    assert.equal(scripts[0].src, 'https://accounts.google.com/gsi/client');
    if (blocked) {
      scripts[0].onerror();
      await tick();
      assert.equal(p.dialogNotice.textContent || p.notice.textContent || '', '');
      assert.match(button.innerHTML, /Continue with Google/);
      assert.deepEqual(p.callbacks, []);
      const retry = p.run('startSignIn()');
      assert.equal(scripts.length, 2);
      scripts[1].onerror();
      await retry;
      assert.match(p.dialogNotice.textContent, /Google sign-in did not load/);
    } else {
      p.window.google = google;
      let rendered;
      p.gis.renderButton = target => { rendered = target; };
      scripts[0].onload();
      await tick();
      assert.equal(p.callbacks.length, 1);
      assert.ok(!p.callbacks[0].auto_select);
      assert.equal(rendered, button);
      assert.deepEqual(p.ordered, []);
      await p.googleSignIn();
      assertExchange(p, 'google', true, googleToken);
    }
  }
});

test('normal boot, session restoration, redirect return and native launch skip both silent providers', async () => {
  const saved = storage();
  saved.setItem(localKey, JSON.stringify({token:serverToken,provider:'google',persistent:true}));
  for (const options of [{url}, {localStorage:saved}, {flow:{invite:uuid,remember:false}}, {native:true}]) {
    const p = await openPage(options);
    assert.deepEqual(p.ordered, []);
    if (options.localStorage) assertSession(p, 'google', true);
    if (options.flow) assertExchange(p, 'microsoft', true, msResult.idToken);
  }
});

test('explicit sign-out forgets the hint and suppresses silent invites until the next interactive sign-in', async () => {
  const first = await openPage();
  first.silent.resolve(msResult);
  await tick();
  await first.run('signOut()');
  assert.equal(first.gis.disabled, true);
  assert.equal(first.localStorage.getItem(hintKey), null);
  const second = await openPage({localStorage:first.localStorage});
  assert.deepEqual(second.ordered, []);
  second.run('chooseSignIn()');
  await tick();
  await second.googleSignIn();
  await tick();
  assertHint(second, 'google', googleEmail);
  second.localStorage.removeItem(localKey);  // Simulate loss/expiry of the saved session.
  const third = await openPage({localStorage:second.localStorage});
  assert.deepEqual(third.ordered, ['google']);
  third.run('clearDeletedPlannerData()');
  assert.equal(third.localStorage.getItem(hintKey), null);
});

test('interactive Google and Microsoft honor an unchecked box outside invites and persist invite sign-ins', async () => {
  for (const invite of [null,uuid]) {
    const google = await openPage({url:invite ? inviteUrl : url});
    if (invite) { google.failGoogle(); google.silent.reject(Error('no session')); }
    else google.run('chooseSignIn()');
    await tick();
    if (!invite) assert.match(google.panel.innerHTML, /data-remember-me checked/);
    await google.googleSignIn();
    await tick();
    assertExchange(google, 'google', !!invite, googleToken);
    const microsoft = await openPage({url, flow:{invite, remember:false}});
    assertExchange(microsoft, 'microsoft', !!invite, msResult.idToken);
    if (invite) {
      assertHint(google, 'google', googleEmail);
      assertHint(microsoft, 'microsoft', msAccount.username);
    } else {
      assert.equal(google.localStorage.getItem(hintKey), null);
      assert.equal(microsoft.localStorage.getItem(hintKey), null);
    }
  }
});

test('native Google and Microsoft persist invite sign-ins while ordinary sign-ins honor the checkbox', async () => {
  for (const provider of ['microsoft','google']) for (const invite of [false,true]) {
    const email = provider === 'microsoft' ? msAccount.username : googleEmail;
    const p = await openPage({url:invite ? inviteUrl : url, native:true,
      reply:body => body.action === 'account-info' ? Response.json({provider, email, linked:false}) : reply(body)});
    p.run('chooseSignIn()');
    await p.run(provider === 'google' ? 'startSignIn()' : 'startMicrosoft(false)');
    assert.deepEqual(p.nativeCalls.map(({provider, settings}) => [provider,settings.persistent]), [[provider,invite]]);
    assertSession(p, provider, invite);
    assert.deepEqual(p.ordered, []);
    if (invite) assertHint(p, provider, email);
  }
});

test('Microsoft invite redirect uses the known login hint and omits the account picker only for invite sign-in', async () => {
  for (const [address,linking] of [[inviteUrl,false], [url,false], [inviteUrl,true]]) {
    const p = await openPage({url:address,hint:{provider:'microsoft',hint:msAccount.username,at:Date.now()}});
    await p.run('startMicrosoft(' + linking + ')');
    const request = p.msCalls.find(call => call.method === 'loginRedirect').request;
    if (address === inviteUrl && !linking) {
      assert.equal(request.prompt, undefined);
      assert.equal(request.loginHint, msAccount.username);
      assert.equal(JSON.parse(p.sessionStorage.getItem(flowKey)).remember, true);
    } else assert.equal(request.prompt, 'select_account');
  }
});

test('an MSAL response inside an iframe never boots the planner, restores a session or calls the server', async () => {
  for (const response of ['#code=test&state=abc','?error=interaction_required&state=abc']) {
    const localStorage = storage();
    localStorage.setItem(localKey, JSON.stringify({token:serverToken,provider:'microsoft',persistent:true}));
    const flow = {invite:uuid,remember:true};
    const p = await openPage({url:url + response, frame:true, localStorage, flow});
    p.window.emit('popstate', {});
    await tick();
    assert.deepEqual(p.renders, []);
    assert.deepEqual(p.requests, []);
    assert.deepEqual(p.msCalls, []);
    assert.deepEqual(p.callbacks, []);
    assert.equal(p.location.href, url + response);
    assert.deepEqual(JSON.parse(p.sessionStorage.getItem(flowKey)), flow);
  }
});
