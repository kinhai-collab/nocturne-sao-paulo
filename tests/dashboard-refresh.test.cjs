'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { planner, calendar, section, dashboardHarness } = require('./helpers/dinner-render.cjs');

const settle = () => new Promise(resolve => setImmediate(resolve));
const response = (data, status = 200) => ({status, ok: status === 200, json: async () => data});

function harness(native = false) {
  const requests = [], notices = [], events = {}, nativeEvents = {};
  const listen = (name, handler) => {events[name] = handler;};
  const button = {dataset: {action: 'refresh-dinners'}, setAttribute(name, value) {this[name] = value;}};
  let now = 60_000, editing = false, renders = 0;
  const h = vm.createContext({
    Date: {now: () => now}, credential: 'account-A', provider: 'google', view: 'dashboard',
    invite: null, signingIn: false, restoringSignIn: false, dashboardRefreshing: false,
    requestInFlight: false, lastMealRefresh: 0, endpoint: '/meal-planner',
    state: {meals: ['original']}, panel: {open: false, querySelector: () => null},
    document: {hidden: false, querySelector: () => editing, addEventListener: listen},
    window: {addEventListener: listen, ...(native && {Capacitor: {Plugins: {App: {
      addListener(name, handler) {nativeEvents[name] = handler; return Promise.resolve();}
    }}}})},
    root: {querySelector: () => button}, render() {renders++;}, message: text => notices.push(text),
    loadSocialInvitations() {},
    fetch: (_url, options) => new Promise((resolve, reject) => {
      requests.push({action: JSON.parse(options.body).action, resolve, reject});
    }),
  });
  vm.runInContext(section(planner, 'async function api(', '\nasync function finishSignIn('), h);
  vm.runInContext(section(planner, 'function paintDashboardRefresh(', '\nfunction timeZoneSelector('), h);
  vm.runInContext(section(planner, "document.addEventListener('click', event=>{", "\npanel.addEventListener('submit'"), h);
  return {
    h, requests, notices, events, nativeEvents, button, get renders() {return renders;},
    tick(amount) {now += amount;}, setEditing(value) {editing = value;},
    click() {events.click({target: {closest: selector => selector === 'button' ? button : null}});},
  };
}

test('visible web tabs and native resume share one 30-second throttle, including failed attempts', async () => {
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
    d.tick(29_999);
    d.events.visibilitychange();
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

test('the signed-in dashboard Refresh control bypasses the throttle, stays busy and reports success or failure', async () => {
  for (const [credential, visible] of [['session', true], ['', false]]) {
    const home = dashboardHarness([], {credential});
    home.render();
    assert.equal(home.root.innerHTML.includes('data-action="refresh-dinners">Refresh'), visible);
  }
  const d = harness();
  d.h.lastMealRefresh = 60_000;
  d.click();
  assert.equal(d.button.disabled, true);
  assert.equal(d.button['aria-busy'], 'true');
  assert.equal(d.button.textContent, 'Refreshing…');
  assert.equal(d.renders, 0);
  d.click();
  d.events.visibilitychange();
  assert.equal(d.requests.length, 1);
  d.requests[0].resolve(response(['new dinners']));
  await settle();
  assert.equal(d.button.disabled, false);
  assert.equal(d.button['aria-busy'], 'false');
  assert.equal(d.button.textContent, 'Refresh');
  assert.deepEqual(d.notices, ['Dinners refreshed.']);
  d.click();
  d.requests[1].resolve(response({error: 'Unavailable'}, 503));
  await settle();
  assert.deepEqual(d.h.state.meals, ['new dinners']);
  assert.match(d.notices.at(-1), /Couldn’t refresh dinners/);
  assert.equal(d.button.disabled, false);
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
