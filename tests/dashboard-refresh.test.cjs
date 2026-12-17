'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { planner, calendar, section, dashboardHarness, baseMeal } = require('./helpers/dinner-render.cjs');

const settle = () => new Promise(resolve => setImmediate(resolve));
const response = (data, status = 200) => ({status, ok: status === 200, json: async () => data});

function signInHarness() {
  const h = dashboardHarness(), requests = new Map(), storage = new Map(), messages = [];
  Object.assign(h, {
    panel: {open: false, querySelector: () => null}, pendingMealId: null, guideBooking: null,
    location: {search: ''}, URLSearchParams, savedSession: () => ({token: 'session'}),
    localStorage: {getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value)},
    clearSocialData() {}, startNotifications() {}, syncGuideSaves() {}, refreshPrivateSaveControls() {},
    message: value => messages.push(value), loadSocialInvitations() { h.api('invitations-list'); },
    api(action) { return new Promise((resolve, reject) => requests.set(action, {resolve, reject})); },
  });
  h.document.querySelector = selector => selector === '[data-view=settings]' ? {} : null;
  vm.runInContext(section(planner, 'async function restoreSession(', '\nasync function signOut('), h);
  vm.runInContext(section(planner, 'async function refresh(', '\nasync function refreshOnReturn('), h);
  vm.runInContext(section(planner, 'async function finishSignIn(', '\nasync function getMicrosoftClient('), h);
  vm.runInContext(section(calendar, 'let calendarAccount', '\nfunction calendarSettingsMarkup('), h);
  const places = fs.readFileSync('planner-private.js', 'utf8');
  vm.runInContext(section(places, 'const privatePlacesKey', '\nasync function accountListWrite('), h);
  return {h, requests, storage, messages};
}

test('first sign-in and restore show dinners after list while optional boot requests are pending', async () => {
  for (const start of ['finishSignIn', 'restoreSession']) {
    const {h, requests, storage} = signInHarness();
    const loading = h[start]();
    assert.deepEqual([...requests.keys()].sort(), ['calendar-status', 'list', 'lists-get']);
    assert.match(h.root.innerHTML, /role="status">Opening your planner…/);
    assert.match(h.root.innerHTML, /class="planner-skeleton" aria-hidden="true">(?:<span><\/span>){3}</);
    requests.get('list').resolve([baseMeal()]);
    await loading;
    assert.equal(h.restoringSignIn, false);
    assert.match(h.root.innerHTML, /class="compact-dashboard"/);
    assert.doesNotMatch(h.root.innerHTML, /Want to connect your calendar|planner-skeleton/);
    assert.equal(storage.size, 0);
    assert.ok(requests.has('calendar-refresh'));
    assert.ok(requests.has('invitations-list'));
    requests.get('calendar-status').resolve({connections: [{status: 'connected'}]});
    requests.get('lists-get').resolve({account: 'self', lists: []});
    await settle();
    assert.doesNotMatch(h.root.innerHTML, /Want to connect your calendar/);
    assert.equal(storage.size, 0);
  }
});

test('late calendar onboarding only renders on an unobstructed dashboard for the same account', async () => {
  for (const change of ['none', 'panel', 'form', 'view', 'account', 'offline']) {
    const {h, requests, storage} = signInHarness();
    const loading = h.finishSignIn();
    requests.get('lists-get').reject(Error('lists offline'));
    requests.get('list').resolve([baseMeal()]);
    await loading;
    if (change === 'panel') h.panel.open = true;
    if (change === 'form') h.document.querySelector = () => ({});
    if (change === 'view') h.view = 'polls';
    if (change === 'account') h.credential = 'other';
    if (change === 'offline') requests.get('calendar-status').reject(Error('calendar offline'));
    else requests.get('calendar-status').resolve({connections: []});
    await settle();
    assert.equal(h.root.innerHTML.includes('Want to connect your calendar?'), change === 'none', change);
    assert.equal(storage.has('enkai-calendar-offer-seen'), change === 'none', change);
  }
});

test('a failed dinner list still surfaces its error while the optional requests are pending', async () => {
  const {h, requests, messages} = signInHarness();
  const loading = h.restoreSession();
  requests.get('list').reject(Error('Could not load your meals.'));
  await loading;
  assert.equal(h.credential, '');
  assert.deepEqual(messages, ['Could not load your meals.']);
  assert.doesNotMatch(h.root.innerHTML, /planner-skeleton/);
  assert.ok(!requests.has('invitations-list'));
});

test('late saved lists update places and the import offer without rebuilding the active screen', async () => {
  const {h, requests} = signInHarness();
  const loading = h.finishSignIn();
  requests.get('list').resolve([baseMeal()]);
  await loading;
  const places = {outerHTML: ''}, appended = [];
  h.root.innerHTML = 'active form';
  h.root.querySelector = selector => selector === '.saved-places' ? places : null;
  h.root.insertAdjacentHTML = (position, markup) => appended.push([position, markup]);
  h.privateListsMarkup = () => vm.runInContext('accountPlaces.data.lists[0].name', h);
  h.privateImportMarkup = () => '<section>Move device places?</section>';
  requests.get('lists-get').resolve({account: 'self', lists: [{id: 'one', name: 'Restaurants'}]});
  await settle();
  assert.equal(places.outerHTML, 'Restaurants');
  assert.deepEqual(appended, [['beforeend', '<section>Move device places?</section>']]);
  assert.equal(h.root.innerHTML, 'active form');
});

function harness(native = false) {
  const requests = [], notices = [], events = {}, nativeEvents = {};
  const listen = (name, handler) => {events[name] = handler;};
  let now = 60_000, editing = false, renders = 0;
  const h = vm.createContext({
    Date: {now: () => now}, microsoftResponseFrame:false, credential: 'account-A', provider: 'google', view: 'dashboard',
    invite: null, signingIn: false, restoringSignIn: false, dashboardRefreshing: false,
    requestInFlight: false, lastMealRefresh: 0, endpoint: '/meal-planner',
    state: {meals: ['original']}, panel: {open: false, querySelector: () => null},
    document: {hidden: false, querySelector: () => editing, addEventListener: listen},
    window: {addEventListener: listen, ...(native && {Capacitor: {Plugins: {App: {
      addListener(name, handler) {nativeEvents[name] = handler; return Promise.resolve();}
    }}}})},
    root: {querySelector: () => null}, render() {renders++;}, message: text => notices.push(text),
    loadSocialInvitations() {},
    fetch: (_url, options) => new Promise((resolve, reject) => {
      requests.push({action: JSON.parse(options.body).action, resolve, reject});
    }),
  });
  vm.runInContext(section(planner, 'async function api(', '\nasync function finishSignIn('), h);
  vm.runInContext(section(planner, "document.addEventListener('click', event=>{", "\npanel.addEventListener('submit'"), h);
  return {
    h, requests, notices, events, nativeEvents, get renders() {return renders;},
    tick(amount) {now += amount;}, setEditing(value) {editing = value;},
  };
}

test('visible web tabs and native resume share one 60-second throttle, including failed attempts', async () => {
  for (const native of [false, true]) {
    const d = harness(native);
    const resume = native ? d.nativeEvents.resume : d.events.visibilitychange;
    d.h.document.hidden = true;
    d.events.visibilitychange();
    assert.equal(d.requests.length, 0);
    d.h.document.hidden = false;
    resume();
    d.events.visibilitychange();
    assert.deepEqual(d.requests.map(row => row.action), ['list']);
    d.requests[0].reject(Error('offline'));
    await settle();
    assert.equal(d.renders, 0);
    assert.deepEqual(d.h.state.meals, ['original']);
    assert.deepEqual(d.notices, []);
    d.tick(59_999);
    d.events.visibilitychange();
    resume();
    assert.equal(d.requests.length, 1);
    d.tick(1);
    resume();
    d.requests[1].resolve(response(['linked dinner']));
    await settle();
    assert.deepEqual(d.h.state.meals, ['linked dinner']);
    assert.equal(d.renders, 1);
  }
});

test('foreground refresh skips signed-out users, panels, forms, saves and other pending requests', async () => {
  const d = harness();
  d.h.credential = '';
  d.events.visibilitychange();
  d.h.credential = 'account-A';
  d.h.panel.open = true;
  d.events.visibilitychange();
  d.h.panel.open = false;
  d.h.view = 'polls';
  d.events.visibilitychange();
  d.h.view = 'dashboard';
  d.setEditing(true);
  d.events.visibilitychange();
  d.setEditing(false);
  d.h.requestInFlight = true;
  d.events.visibilitychange();
  d.h.requestInFlight = false;
  assert.equal(d.requests.length, 0);
  const otherRequest = d.h.api('calendar-status');
  d.events.visibilitychange();
  assert.deepEqual(d.requests.map(r => r.action), ['calendar-status']);
  d.requests[0].resolve(response({}));
  await otherRequest;
  d.events.visibilitychange();
  assert.equal(d.requests[1].action, 'list');
  d.requests[1].resolve(response(['new']));
  await settle();
  assert.deepEqual(d.h.state.meals, ['new']);
});

test('a refresh finishing after a panel opens, a form opens, a save starts or the account changes leaves the screen alone', async () => {
  for (const change of [d => {d.h.panel.open = true;}, d => d.setEditing(true),
    d => {d.h.requestInFlight = true;}, d => {d.h.credential = 'account-B';}, d => {d.h.view = 'settings';}]) {
    const d = harness();
    d.events.visibilitychange();
    change(d);
    d.requests[0].resolve(response(['stale']));
    await settle();
    assert.equal(d.renders, 0);
    assert.deepEqual(d.h.state.meals, ['original']);
  }
});

test('a foreground response cannot replace the meals fetched by a later user action', async () => {
  const d = harness();
  d.events.visibilitychange();
  const later = d.h.refresh();
  d.requests[1].resolve(response(['just saved']));
  await later;
  d.requests[0].resolve(response(['stale']));
  await settle();
  assert.equal(d.renders, 1);
  assert.deepEqual(d.h.state.meals, ['just saved']);
});

test('the dashboard header has no Refresh control; refreshing stays automatic', () => {
  for (const credential of ['session', '']) {
    const home = dashboardHarness([], {credential});
    home.render();
    assert.doesNotMatch(home.root.innerHTML, /refresh-dinners|>Refresh</);
  }
  const home = dashboardHarness([baseMeal()], {credential: 'session'});
  home.render();
  assert.doesNotMatch(home.root.innerHTML, /refresh-dinners|>Refresh</);
  assert.match(home.root.innerHTML, /Set up a date/);
  assert.doesNotMatch(planner, /refresh-dinners|paintDashboardRefresh/);
});

test('calendar visibility and page restoration update calendar data without a second dinner reload', async () => {
  const d = harness();
  const calendarEvents = {};
  const calls = [];
  const h = vm.createContext({
    document: {addEventListener: (name, fn) => {calendarEvents[name] = fn;}, querySelectorAll: () => []},
    window: {addEventListener: (name, fn) => {calendarEvents[name] = fn;}},
    location: {search: ''}, URLSearchParams, credential: 'account-A', requestInFlight: false,
    panel: d.h.panel, persistOpenDraft() {}, api: async action => {calls.push(action); return {};},
    refresh: () => calls.push('list'),
  });
  vm.runInContext(calendar, h);
  calendarEvents.visibilitychange();
  await settle();
  calendarEvents.pageshow({persisted: true});
  await settle();
  assert.deepEqual(calls, ['calendar-status', 'calendar-refresh']);
  h.panel.open = true;
  vm.runInContext('calendarStatusAt = 0; calendarQueueAt = 0;', h);
  calendarEvents.visibilitychange();
  await settle();
  assert.deepEqual(calls, ['calendar-status', 'calendar-refresh']);
});
