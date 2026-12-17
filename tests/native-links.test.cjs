'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { loadMealLabels, section, planner, mobile } = require('./helpers/dinner-render.cjs');
const read = file => fs.readFileSync(require.resolve(file), 'utf8');
const parser = read('../native/ios-invites.js');
const shell = read('../native/ios-shell.js');
const uuid = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const code = id => Buffer.from(id.replaceAll('-', ''), 'hex').toString('base64url');
const link = id => 'enkai://invite?code=' + code(id);
const site = 'https://kinhai-collab.github.io/nocturne-sao-paulo/';
const preview = 'https://enkai-invites.vercel.app/i';
const tick = () => new Promise(resolve => setImmediate(resolve));

function boot({native = true, plannerPage = true, storage = new Map()} = {}) {
  const handlers = {}, navigations = [], calls = [], messages = [];
  let resolveLaunch, launchCount = 0;
  const launch = new Promise(resolve => { resolveLaunch = resolve; });
  const listen = (name, fn) => { handlers[name] = fn; };
  const window = { addEventListener: listen, Capacitor: {isNativePlatform: () => native, Plugins: {
    App: {addListener: listen, getLaunchUrl() { launchCount++; return launch; }}
  }}};
  if (native) window.EnkaiNativeApp = {native: true};
  const location = {href: 'capacitor://localhost/index.html', assign: path => navigations.push(path)};
  const sessionStorage = {getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value)};
  const context = vm.createContext({ window, URL, URLSearchParams, atob, sessionStorage, location,
    document: {querySelector: () => plannerPage ? {} : null, addEventListener: listen},
    history: {pushState: (_state, _title, url) => {location.href = url.href;}},
    message: text => messages.push(text), fetch: () => calls.push(['unexpected fetch'])
  });
  const run = source => vm.runInContext(source, context);
  run(parser);
  run(shell);
  return {window, location, handlers, calls, messages, navigations, storage, context, run,
    get launchCount() { return launchCount; },
    tap: url => handlers.appUrlOpen({url}),
    async launch(url) { resolveLaunch({url}); await tick(); }
  };
}

function mountPlanner(h, {signedIn = false, restore = Promise.resolve(), member = false} = {}) {
  const meals = [{id: 'member-dinner'}], opened = [], panels = [];
  const noop = () => {};
  Object.assign(h.context, {
    credential: signedIn ? 'session' : '', invite: null, invitationPreview: null, inviteError: '',
    pendingMealId: 'previous-dinner', activeMeal: null, guideBooking: null, calendarNotice: null,
    state: {meals}, root: {}, panel: {open: false, close() { this.open = false; }},
    savedSession: () => null, restoreSession: () => restore, microsoftFlowKey: 'ms-flow',
    microsoftResponseFrame:false, openSignIn: false, queueCalendarRefresh: noop, render: noop, persistOpenDraft: noop,
    clearSocialData: noop, clearAccountPlaceLists: noop, startNotifications: noop, loadCalendarStatus: noop,
    refresh: noop, loadAccountPlaceLists: noop, loadSocialInvitations: noop, loadDinnerPhoto: noop,
    mealDetails: meal => opened.push(meal.id), show: (title, html) => panels.push({title, html}),
    api: async (action, payload) => {h.calls.push([action, payload.invite]); return {title: 'Dinner'};},
    socialRequest: async (action, payload) => {
      h.calls.push([action, payload.invite]);
      return member ? {id: meals[0].id} : {};
    }
  });
  loadMealLabels(h.context);
  const social = read('../planner-social.js');
  h.run(social.match(/^const socialId = [^\n]+/m)[0]);
  h.run(section(mobile, 'async function loadInvitation()', 'async function joinInvitation('));
  h.run(section(planner, 'async function finishSignIn()', 'async function getMicrosoftClient()'));
  h.run(section(planner, 'function chooseSignIn(', 'async function startSignIn('));
  h.run(planner.slice(planner.indexOf('async function bootPlannerSignIn()')));
  return {opened, panels};
}

test('queued launch opens the preview, offers native sign-in and resumes the same dinner after sign-in', async () => {
  const h = boot();
  await h.launch(link(uuid));
  h.tap(link(uuid)); // iOS can report a cold tap through both APIs.
  let completeRestore;
  const restore = new Promise(resolve => { completeRestore = resolve; });
  const {opened, panels} = mountPlanner(h, {restore, member: true});
  await tick();
  assert.deepEqual(h.calls, []);
  completeRestore();
  await tick();
  assert.deepEqual(h.calls, [['preview', uuid]]);
  assert.equal(h.context.invitationPreview.title, 'Dinner');
  assert.equal(h.context.pendingMealId, null);
  assert.equal(new URL(h.location.href).hash, '#invite=' + uuid);
  h.run('chooseSignIn()');
  assert.equal(panels[0].title, 'Join this date');
  assert.match(panels[0].html, /data-action="signin">Continue with Google/);
  assert.match(panels[0].html, /Continue with Outlook/);
  h.context.credential = 'session';
  await h.run('finishSignIn()');
  assert.deepEqual(h.calls, [['preview', uuid], ['invitation-member', uuid]]);
  assert.deepEqual(opened, ['member-dinner']);
  assert.deepEqual(h.navigations, []);
});

test('warm taps run the website membership check and preview without enrolling the visitor', async () => {
  for (const member of [true, false]) {
    const h = boot();
    const {opened} = mountPlanner(h, {signedIn: true, member});
    await h.launch();
    h.tap(link(uuid));
    await tick();
    assert.deepEqual(h.calls, member ? [['invitation-member', uuid]] :
      [['invitation-member', uuid], ['preview', uuid]]);
    assert.deepEqual(opened, member ? ['member-dinner'] : []);
    assert.deepEqual(h.navigations, []);
  }
});

test('latest startup tap wins and a delayed getLaunchUrl cannot reopen the old dinner', async () => {
  const h = boot(), opened = [];
  h.tap(link(uuid));
  h.tap(link(other));
  h.window.EnkaiNativeInvites.onOpen(id => opened.push(id));
  await h.launch(link(uuid));
  assert.deepEqual(opened, [other]);
  const reloaded = boot({storage: h.storage});
  reloaded.window.EnkaiNativeInvites.onOpen(id => opened.push(id));
  await reloaded.launch(link(uuid));
  assert.equal(reloaded.launchCount, 0);
  assert.deepEqual(opened, [other]);
  reloaded.tap(link(uuid));
  assert.deepEqual(opened, [other, uuid]);
});

test('launch echo is consumed once while a later tap on the same link works', async () => {
  for (const coldEcho of [true, false]) {
    const h = boot(), opened = [];
    h.window.EnkaiNativeInvites.onOpen(id => opened.push(id));
    await h.launch(link(uuid));
    if (coldEcho) h.tap(link(uuid));
    assert.deepEqual(opened, [uuid]);
    h.handlers.pause();
    h.tap(link(uuid));
    assert.deepEqual(opened, [uuid, uuid]);
  }
  const h = boot(), opened = [];
  h.window.EnkaiNativeInvites.onOpen(id => opened.push(id));
  h.handlers.popstate();
  await h.launch(link(uuid));
  assert.deepEqual(opened, []);
});

test('navigating during slow restoration discards a queued launch and a later deliberate tap still opens', async () => {
  const h = boot();
  let completeRestore;
  const restore = new Promise(resolve => { completeRestore = resolve; });
  mountPlanner(h, {restore});
  await h.launch(link(uuid));
  h.handlers.click({target: {closest: selector => selector.includes('[data-view]') ? {} : null}});
  h.tap(link(uuid)); // Late echo from the same activation.
  completeRestore();
  await tick();
  assert.deepEqual(h.calls, []);
  h.handlers.pause();
  h.tap(link(uuid));
  await tick();
  assert.deepEqual(h.calls, [['preview', uuid]]);
});

test('a tap on a bundled secondary page goes directly to the local planner once', async () => {
  const h = boot({plannerPage: false});
  h.tap(link(uuid));
  await h.launch(link(uuid));
  assert.deepEqual(h.navigations, ['/planner.html#invite=' + uuid]);
  const home = boot({storage: h.storage});
  await home.launch(link(uuid));
  assert.equal(home.launchCount, 0);
  assert.deepEqual(home.navigations, []);
});

test('only the UUID reaches the planner for shared links with supported presentation parameters', async () => {
  const h = boot(), opened = [];
  h.window.EnkaiNativeInvites.onOpen(id => opened.push(id));
  const urls = [link(uuid), link(uuid) + '&theme=supper-club', site + 'invite/restaurant.html?code=' + code(uuid),
    site + 'i.html?code=' + code(uuid) + '&theme=after-hours',
    preview + '?code=' + code(uuid) + '&theme=supper-club&v=2&image=food1',
    site + 'planner.html?theme=after-hours#invite=' + uuid, 'enkai://invite#invite=' + uuid];
  for (const url of urls) h.tap(url);
  assert.deepEqual(opened, urls.map(() => uuid));
});

test('rejected cold and warm links have no planner, network, navigation or message effects', async () => {
  const compact = code(uuid);
  for (const url of [
    'https://foreign.example/i?code=' + compact, site + 'index.html?code=' + compact,
    'enkai://login?code=' + compact, 'enkai://calendar?result=connected&meal=' + uuid,
    'enkai://calendar?calendar=connected&meal=' + uuid + '&theme=after-hours',
    'msauth.com.kinhai.enkai.beta://auth?code=' + compact, 'enkai://invite?code=invalid',
    'enkai://invite:42?code=' + compact, 'enkai://user@invite?code=' + compact,
    link(uuid) + '&extra=1', link(uuid) + '&code=' + compact, link(uuid) + '&theme=invalid',
    link(uuid) + '&theme=after-hours&theme=supper-club', link(uuid) + '#other',
    link(uuid) + '#invite=' + uuid, site + 'i.html?code=' + compact + '&v=1',
    preview + '?code=' + compact + '&v=0', preview + '?code=' + compact + '&image=other',
    preview + '?code=' + compact + '&state=x', site + 'planner.html#invite=' + uuid + '&calendar=connected',
  ]) {
    const h = boot(), opened = [];
    await h.launch(url);
    h.window.EnkaiNativeInvites.onOpen(id => opened.push(id));
    h.tap(url);
    assert.deepEqual([...opened, ...h.calls, ...h.messages, ...h.navigations], []);
  }
});

test('website bootstrap never installs a listener, planner hook or launch marker', async () => {
  const h = boot({native: false});
  assert.equal(h.window.EnkaiNativeInvites, undefined);
  assert.deepEqual(h.handlers, {});
  assert.equal(h.launchCount, 0);
  assert.equal(h.storage.size, 0);
});
