'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const read = name => fs.readFileSync(require.resolve(name), 'utf8');
const calendar = read('../planner-calendar.js'), auth = read('../native/ios-auth.js');
const planner = read('../planner.js');
const finishSignIn = planner.slice(planner.indexOf('async function finishSignIn()'), planner.indexOf('async function getMicrosoftClient()'));
const mealId = '11111111-1111-4111-8111-111111111111';
const google = 'https://accounts.google.com/o/oauth2/v2/auth?state=opaque';
const outlook = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize?state=opaque';
const notices = {
  connected: 'Calendar connected.',
  cancelled: 'Calendar connection cancelled. You can still respond.',
  failed: 'Calendar connection was not completed. Try again in Settings.',
  unavailable: 'Your calendar provider could not be reached. Try connecting again later in Settings. You can still vote and RSVP.',
};
const noop = () => {};

function deferred() {
  let resolve;
  const promise = new Promise(done => {resolve = done;});
  return {promise, resolve};
}
function harness({native = true, meal = null, search = '', authorizeUrl = google, sheet, status} = {}) {
  const starts = [], requests = [], redirects = [], screens = [], messages = [];
  const addresses = [];
  const location = new URL('https://kinhai-collab.github.io/nocturne-sao-paulo/planner.html' + search);
  location.assign = url => redirects.push(url);
  const window = {addEventListener: noop, Capacitor: {isNativePlatform: () => native, Plugins: {EnkaiAuth: {
    start: async args => { starts.push({...args}); return sheet?.(); },
  }}}};
  const document = {addEventListener: noop, querySelectorAll: () => [], body: {dataset: {plannerTheme: 'after-hours'}}};
  const button = {disabled: false};
  const context = vm.createContext({window, document, URL, URLSearchParams, location,
    history: {replaceState: (_state, _title, url) => {location.href = url.href;}},
    panel: {open: Boolean(meal), querySelector: () => button}, state: {meals: [{id: mealId}]},
    requestInFlight: false, setMealAddress: (id, replace) => addresses.push([id, replace]),
    activeMeal: meal && {id: meal}, credential: 'session', invite: null, guideBooking: null, pendingMealId: null,
    clearSocialData: noop, clearAccountPlaceLists: noop, render: noop, startNotifications: noop, refresh: noop,
    loadAccountPlaceLists: noop, loadSocialInvitations: noop, persistOpenDraft: noop,
    message: value => messages.push(value), applyPlannerTheme: value => {document.body.dataset.plannerTheme = value;},
    navigatePlanner: view => screens.push(view), mealDetails: meal => screens.push(meal?.id),
    api: async (action, payload) => {
      requests.push({action, ...(payload && {payload: {...payload}})});
      if (action === 'calendar-connect') return {url: authorizeUrl};
      if (action === 'calendar-status') return status ? status() : {connections: [{status: 'connected'}]};
      assert.fail('Unexpected calendar API ' + action);
    },
  });
  const run = code => vm.runInContext(code, context);
  run(auth);
  run(calendar);
  run(finishSignIn);
  run("calendarStatusAt = calendarQueueAt = Date.now(); calendarChecks.set('old', {})");
  return {starts, requests, redirects, screens, messages, run, location, document, button, context, addresses};
}

test('Google and Outlook calendar connections use the sheet and return to the signed-in meal or settings', async () => {
  for (const [provider, authorizeUrl, meal] of [['google', google, mealId], ['microsoft', outlook, null]]) {
    for (const [status, notice] of Object.entries(notices)) {
      const destination = meal ? 'meal=' + meal : 'view=settings';
      const h = harness({authorizeUrl, meal, sheet: () => ({url: 'enkai://calendar?calendar=' + status + '&' + destination + '&theme=supper-club'})});
      await h.run(`connectCalendar('${provider}')`);
      assert.deepEqual(h.requests, [
        {action: 'calendar-connect', payload: {provider, theme: 'after-hours', id: meal || undefined, returnTo: 'app'}},
        {action: 'calendar-status'},
      ]);
      assert.deepEqual(h.starts, [{url: authorizeUrl, callbackScheme: 'enkai'}]);
      assert.deepEqual(h.redirects, []);
      assert.deepEqual(h.screens, [meal || 'settings']);
      assert.deepEqual(h.messages, [notice]);
      assert.equal(h.document.body.dataset.plannerTheme, 'supper-club');
      assert.equal(h.run('connectedCalendars().length'), 1);
      assert.equal(h.run('calendarChecks.size'), 0);
    }
  }
});

test('dismissed and failed sheets return to the starting screen with the corresponding website message', async () => {
  for (const [code, status] of [['cancelled', 'cancelled'], ['failed', 'failed'], [undefined, 'failed']]) {
    const h = harness({meal: mealId, sheet: () => {throw Object.assign(Error('provider details'), {code});}});
    await h.run("connectCalendar('google')");
    assert.deepEqual(h.messages, [notices[status]]);
    assert.deepEqual(h.screens, [mealId]);
    assert.equal(h.document.body.dataset.plannerTheme, 'after-hours');
    assert.deepEqual(h.redirects, []);
    assert.equal(h.button.disabled, false);
  }
});

test('malformed sheet returns show only a failed notice and never follow the supplied destination', async () => {
  const prefix = 'enkai://calendar?', query = 'calendar=connected&theme=supper-club&meal=' + mealId;
  for (const url of [
    undefined, '', 'https://calendar?' + query, 'enkai://invite?' + query, 'enkai://calendar/?' + query,
    'enkai://user@calendar?' + query, 'enkai://calendar:42?' + query, 'enkai://calendar/extra?' + query,
    prefix + query + '#', prefix + query + '#code=private', prefix + query + '&code=private',
    prefix + query + '&view=settings', prefix + query + '&calendar=failed', prefix + query + '&meal=' + mealId,
    prefix + query + '&theme=after-hours', prefix + query.replace('&theme=supper-club', ''),
    prefix + query.replace('&meal=' + mealId, ''), prefix + query.replace('supper-club', 'other'),
    prefix + query.replace('connected', 'unknown'), prefix + query.replace(mealId, 'bad'),
    prefix + query.replace('meal=' + mealId, 'view=dashboard'), prefix + query + '&',
  ]) {
    const h = harness({sheet: () => ({url})});
    await h.run("connectCalendar('google')");
    assert.deepEqual(h.messages, [notices.failed]);
    assert.deepEqual(h.screens, ['settings']);
    assert.deepEqual(h.redirects, []);
    assert.equal(h.document.body.dataset.plannerTheme, 'after-hours');
  }
});

test('a calendar sheet opens only for an HTTPS provider URL', async () => {
  for (const authorizeUrl of ['https://accounts.google.com.example/auth', 'http://accounts.google.com/auth',
    'https://user@accounts.google.com/auth', 'https://login.microsoftonline.com:444/auth', '/auth']) {
    const h = harness({authorizeUrl});
    await h.run("connectCalendar('google')");
    assert.deepEqual(h.starts, []); assert.deepEqual(h.redirects, []);
    assert.deepEqual(h.messages, [notices.failed]);
  }
});

test('the website redirects to the provider without an app flag and retains its calendar return notices', async () => {
  for (const [status, notice] of Object.entries(notices)) {
    const h = harness({native: false, search: '?view=settings&calendar=' + status});
    await h.run("connectCalendar('google')");
    assert.deepEqual(h.requests, [{action: 'calendar-connect', payload: {provider: 'google', theme: 'after-hours', id: undefined}}]);
    assert.deepEqual(h.redirects, [google]);
    assert.deepEqual(h.starts, []);
    assert.deepEqual(h.messages, []);
    await h.run('finishSignIn()');
    assert.deepEqual(h.messages, [notice]);
    assert.equal(h.location.search, '?view=settings');
  }
});

test('a second provider tap is ignored through the status refresh and can retry when the first attempt finishes', async () => {
  const sheet = deferred(), opened = deferred(), status = deferred(), readingStatus = deferred();
  const h = harness({
    sheet: () => {opened.resolve(); return sheet.promise;},
    status: () => {readingStatus.resolve(); return status.promise;},
  });
  const first = h.run("connectCalendar('google')");
  await h.run("connectCalendar('microsoft')");
  await opened.promise;
  assert.equal(h.starts.length, 1); assert.equal(h.requests.length, 1);
  sheet.resolve({url: 'enkai://calendar?calendar=connected&theme=supper-club&view=settings'});
  await readingStatus.promise;
  await h.run("connectCalendar('microsoft')");
  assert.equal(h.starts.length, 1); assert.equal(h.requests.length, 2);
  status.resolve({connections: []});
  await first;
  assert.deepEqual(h.messages, [notices.connected]);
  await h.run("connectCalendar('microsoft')");
  assert.equal(h.starts.length, 2);
});

test('a later account can start a new attempt while an old sheet completion is ignored', async () => {
  const oldSheet = deferred(), newSheet = deferred(), opened = deferred();
  let first = true;
  const h = harness({sheet: () => {
    if (first) {first = false; opened.resolve(); return oldSheet.promise;}
    return newSheet.promise;
  }});
  const stale = h.run("connectCalendar('google')");
  await opened.promise;
  h.run("credential = 'another-session'");
  const current = h.run("connectCalendar('microsoft')");
  oldSheet.resolve({url: 'enkai://calendar?calendar=connected&theme=supper-club&meal=' + mealId});
  await stale;
  assert.equal(h.button.disabled, true);
  assert.deepEqual(h.screens, []); assert.deepEqual(h.messages, []);
  assert.equal(h.requests.length, 2);
  newSheet.resolve({url: 'enkai://calendar?calendar=cancelled&theme=after-hours&view=settings'});
  await current;
  assert.deepEqual(h.screens, ['settings']); assert.deepEqual(h.messages, [notices.cancelled]);
});

test('main Settings ignores a previously dismissed meal, and an inaccessible returned meal uses the dinner fallback', async () => {
  const settings = harness({meal: mealId, sheet: () => {throw {code: 'cancelled'};}});
  settings.run('panel.open = false');
  await settings.run("connectCalendar('google')");
  assert.equal(settings.requests[0].payload.id, undefined);
  assert.deepEqual(settings.screens, ['settings']);
  const dinner = harness({meal: mealId, sheet: () => ({url: 'enkai://calendar?calendar=failed&theme=after-hours&meal=' + mealId})});
  dinner.run('state.meals = []');
  await dinner.run("connectCalendar('google')");
  assert.deepEqual(dinner.addresses, [[mealId, true]]);
  assert.equal(dinner.run('activeMeal'), null);
  assert.deepEqual(dinner.screens, [undefined]);
  assert.deepEqual(dinner.messages, [notices.failed]);
});

test('an older background status and dinner refresh preserve the returned status and notice', async () => {
  const oldStatus = deferred();
  let calls = 0;
  const h = harness({meal: mealId, sheet: () => ({url: 'enkai://calendar?calendar=connected&theme=after-hours&meal=' + mealId}),
    status: () => ++calls === 1 ? oldStatus.promise : {connections: [{status: 'connected'}]}});
  let detail = null;
  h.context.panel.querySelector = selector => selector === '.dinner-detail' ? detail : h.button;
  h.context.mealDetails = meal => {detail = {}; h.screens.push(meal?.id);};
  h.run('calendarStatusAt = 0; panel.open = false');
  const background = h.run('refreshCalendars()');
  h.run('panel.open = true');
  await h.run("connectCalendar('google')");
  oldStatus.resolve({connections: []});
  await background;
  assert.equal(h.run('connectedCalendars().length'), 1);
  assert.deepEqual(h.screens, [mealId]);
  assert.deepEqual(h.messages, [notices.connected]);
});

test('an expired calendar request cannot sign out an account that signed in while it was pending', async () => {
  const expired = deferred(), h = harness();
  const sent = [];
  Object.assign(h.context, {endpoint: 'https://backend.example/meal-planner', provider: 'google',
    fetch: async (_url, options) => {sent.push(options.headers.Authorization); return expired.promise;}});
  h.run(planner.slice(planner.indexOf('async function api('), planner.indexOf('async function refresh(')));
  const pending = h.run("api('calendar-status')");
  h.run("credential = 'another-session'");
  expired.resolve({status: 401, ok: false, json: async () => ({error: 'Expired session.'})});
  await assert.rejects(pending, {message: 'Expired session.'});
  assert.deepEqual(sent, ['Bearer session']);
  assert.equal(h.run('credential'), 'another-session');
});
