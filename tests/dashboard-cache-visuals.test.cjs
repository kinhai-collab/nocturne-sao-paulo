'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {dashboardHarness, baseMeal, first} = require('./helpers/dinner-render.cjs');

test('saved card text matches the fresh RSVP pill, host first name, overflow counts and polling descriptor', () => {
  const h = dashboardHarness();
  vm.runInContext(fs.readFileSync('dinner-state.js', 'utf8'), h);
  const handle = '00000000-0000-4000-8000-000000000100';
  h.socialPersonLabel = (name, handle) => handle ? name + ' (' + handle + ')' : name;
  for (const organizer of [true, false]) for (const overrides of [
    {selectedTime:first, restaurant:'Cedar', myVote:{attendance:'going'}},
    {selectedTime:first, restaurant:'Cedar', myVote:{attendance:'maybe', needsReconfirmation:true}},
    {selectedTime:first, restaurant:'', restaurants:['Cedar','Oak']},
    {selectedTime:null, restaurant:'', restaurants:[]},
  ]) {
    const fresh = baseMeal({organizer, hostName:'Jules Jones', hostProfile:handle,
      guests:['Friend A','Friend B','Friend A'], attendanceResponses:['Alex','Mia','Mat','Rae','Em'].map(name =>
        ({name, attendance:'going', profileHandle:handle})), ...overrides});
    const [saved] = h.EnkaiDashboardCache.dashboardCacheSnapshot([fresh]);
    assert.equal(saved.hostName, 'Jules');
    for (const variant of ['next-up','row','poll']) assert.equal(h.card(saved, variant), h.card(fresh, variant));
  }
});

test('cached cards defer guide images, Next Up prefetch, and avatar lookups until the list is fresh', () => {
  const dinners = [
    baseMeal({id:'next', selectedTime:first, restaurant:'Cedar', hasPhoto:true}),
    baseMeal({id:'later', selectedTime:'2026-12-20T12:00:00Z', restaurant:'Guide venue'}),
  ];
  const h = dashboardHarness(dinners, {guideVenue: name => name === 'Guide venue' ? {image:'guide.webp'} : null});
  const image = {dataset:{dashboardSrc:'guide.webp'}}, next = {dataset:{id:'next'}};
  const dashboard = {isConnected:true}, requests = [], frames = [];
  h.pendingMealId = null;
  h.state.dashboardStale = true;
  h.window = {requestAnimationFrame: fn => frames.push(fn)};
  h.setTimeout = fn => fn();
  h.prefetchDinnerPhoto = id => requests.push(id);
  h.loadSocialProfiles = target => requests.push(target);
  h.root.querySelector = selector => ({'.next-up.no-photo':next, '.compact-dashboard':dashboard})[selector];
  h.root.querySelectorAll = selector => selector === '[data-dashboard-src]' ? [image] : [];
  h.render();
  assert.deepEqual(requests, []);
  assert.deepEqual(frames, []);
  assert.match(h.root.innerHTML, /<img data-dashboard-src="guide.webp"/);
  assert.doesNotMatch(h.root.innerHTML, /<img[^>]*\ssrc=/);
  assert.match(h.card(dinners[1], 'next-up'), /class="next-up-photo" data-dashboard-src="guide.webp"/);
  const displayed = h.root.innerHTML;
  h.state.dashboardStale = false;
  h.hydrateDashboardMedia();
  assert.equal(h.root.innerHTML, displayed);
  assert.equal(image.src, 'guide.webp');
  assert.deepEqual(requests, ['next']);
  assert.equal(frames.length, 1);
  frames[0]();
  assert.deepEqual(requests, ['next', dashboard]);
});

test('changed dinners restore open groups, the focused dinner and the scroll position after one render', () => {
  const h = dashboardHarness();
  const scroll = {scrollTop:670, scrollLeft:12};
  const focused = {tagName:'BUTTON', dataset:{action:'meal', id:'past'}, getAttribute:() => null, closest:() => null};
  const replacement = {...focused, focus(options) {
    assert.equal(options.preventScroll, true);
    h.document.activeElement = this;
  }};
  const group = {open:true, querySelector:() => ({textContent:'Past meals'})};
  const freshGroup = {...group, open:false};
  let renders = 0;
  h.document.activeElement = focused;
  h.document.scrollingElement = scroll;
  h.root.contains = el => el === focused;
  h.root.querySelectorAll = selector => ({
    'details.meal-group[open]':[group],
    'details.meal-group':[freshGroup],
    'button, summary, a[href]':[{...replacement, dataset:{action:'meal', id:'another'}}, replacement],
  })[selector] || [];
  h.render = () => {
    renders++;
    scroll.scrollTop = scroll.scrollLeft = 0;
    h.document.activeElement = null;
  };
  h.renderFreshDashboard();
  assert.equal(renders, 1);
  assert.equal(freshGroup.open, true);
  assert.equal(h.document.activeElement, replacement);
  assert.deepEqual(scroll, {scrollTop:670, scrollLeft:12});
});
