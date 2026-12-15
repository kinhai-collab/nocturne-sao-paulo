const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { derive } = require('../dinner-state.js');
const { renderDinner, baseMeal, first, section, escape, loadMealLabels, planner, mobile } = require('./helpers/dinner-render.cjs');
const css = fs.readFileSync('planner.css', 'utf8');
const bars = html => [...html.matchAll(/<(?:section|div) class="[^"]*\bpinned-action\b[^>]*>[\s\S]*?<\/(?:section|div)>/g)].map(match => match[0]);
const primaryCount = html => (html.match(/class="[^"]*\bprimary\b/g) || []).length;
const privateCopy = /\d+\s+of\s+\d+|Chloe|Private peer|987|\b(?:counts?|votes?|leads?|ties|declines?|attendees|attendance)\b|hasn.t answered/i;

test('every actionable dinner stage has one private pinned primary, with response forms taking priority', () => {
  const cases = [
    [{ organizer: true }, 'choosing-date', 'Share invitation'],
    [{ organizer: true, hasOtherResponses: true }, 'choosing-date', 'Share invitation'],
    [{ organizer: true, selectedTime: first }, 'choosing-restaurant', 'Share invitation'],
    [{ organizer: true, selectedTime: first, hasOtherResponses: true }, 'choosing-restaurant', 'Share invitation'],
    [{ organizer: true, selectedTime: first, restaurants: [] }, 'needs-restaurant-options', 'Share invitation'],
    [{ organizer: true, selectedTime: first, restaurant: 'Cedar' }, 'reservation-needed', 'Share invitation'],
    ...['Booked', 'Confirmed', 'In-person booking only'].map(status => [
      { organizer: true, selectedTime: first, restaurant: 'Cedar', status }, 'confirmed', 'Share invitation']),
    [{ organizer: false }, 'choosing-date', 'Save availability'],
    [{ organizer: false, selectedTime: first }, 'choosing-restaurant', 'Save availability'],
    [{ organizer: false, selectedTime: first, restaurant: 'Cedar' }, 'rsvp-needed', 'Save RSVP'],
    [{ organizer: false, selectedTime: first, restaurant: 'Cedar', myVote: { attendance: 'going', needsReconfirmation: true } }, 'rsvp-needed', 'Save RSVP'],
    [{ organizer: false, selectedTime: first, restaurant: 'Cedar', status: 'Booked', myVote: { attendance: 'going' } }, 'confirmed', 'Save RSVP'],
  ];
  for (const [overrides, stage, label] of cases) {
    const meal = baseMeal({ guests: ['Private peer'], joinedCount: 987,
      responses: [{ name: 'Private peer', vote: { times: ['PRIVATE_TIME'] } }], ...overrides });
    const dinner = derive(meal, { now: '2026-11-26' });
    assert.equal(dinner.stage, stage);
    const html = renderDinner(meal), pinned = bars(html);
    assert.equal(pinned.length, 1, stage + '/' + dinner.role);
    assert.equal(primaryCount(html), 1);
    assert(pinned[0].includes('>' + label + '</button>'));
    assert.doesNotMatch(pinned[0].replace(/<[^>]+>/g,' '), privateCopy);
    assert.doesNotMatch(pinned[0], /PRIVATE_TIME|answers|responses/i);
    if (meal.organizer) {
      assert.match(pinned[0], /data-action="share"/);
      assert.equal((html.match(/data-action="share"/g) || []).length, 1);
      assert.equal((html.match(/data-action="cancel-dinner"/g) || []).length, 1);
      assert.doesNotMatch(html, /sticky-actions/);
    } else {
      assert.match(pinned[0], /sticky-actions/);
      assert.doesNotMatch(html, /dinner-action|data-action="dinner-next"/);
      assert.doesNotMatch(html, /data-action="share"|data-action="cancel-dinner"/);
    }
  }
});

test('receipts pin the existing edit action, then yield to the response submit when editing', () => {
  for (const overrides of [{}, { selectedTime: first, restaurant: 'Cedar', myVote: { attendance: 'going' } }]) {
    const meal = baseMeal(overrides);
    const receipt = renderDinner(meal, true);
    assert.equal(bars(receipt).length, 1);
    assert.equal(primaryCount(receipt), 1);
    assert.match(bars(receipt)[0], /data-action="dinner-next">Change my response/);
    assert.doesNotMatch(bars(receipt)[0], privateCopy);
    const editing = renderDinner(meal);
    assert.equal(bars(editing).length, 1);
    assert.match(bars(editing)[0], /sticky-actions/);
    assert.doesNotMatch(editing, /dinner-action/);
  }
});

test('cancelled dinners and guests with no response available have no pinned action', () => {
  for (const organizer of [true, false]) for (const receipt of [true, false]) {
    for (const overrides of [{ cancelled: true }, { selectedTime: '2026-01-01T23:00:00.000Z', restaurant: 'Cedar' }]) {
      const meal = baseMeal({ organizer, ...overrides });
      assert.equal(derive(meal, { now: '2026-11-26' }).nextAction, null);
      const html = renderDinner(meal, receipt);
      const hostCanShare = organizer && !meal.cancelled;
      assert.equal(bars(html).length, Number(hostCanShare));
      assert.equal(primaryCount(html), Number(hostCanShare));
      if (hostCanShare) assert.match(bars(html)[0], /data-action="share">Share invitation/);
      assert.doesNotMatch(html, /data-form="respond"/);
    }
  }
  const waiting = baseMeal({ selectedTime: first, restaurants: [] });
  assert.equal(derive(waiting, { now: '2026-11-26' }).nextAction, null);
  assert.equal(bars(renderDinner(waiting)).length, 0);
});

test('the guest receipt action reopens and focuses the response form for the same dinner', () => {
  const calls = [], meal = baseMeal({organizer:false});
  const form = {scrollIntoView: () => calls.push('scroll'), querySelector: selector => {
    assert.equal(selector, 'input'); return {focus: () => calls.push('focus')};
  }};
  const context = vm.createContext({ activeMeal: meal, dinnerState: () => ({nextAction: {id: 'respond'}}),
    panel: {querySelector: selector => {assert.equal(selector, '[data-form=respond]'); return form;}},
    responseReceipt: meal.id, mealDetails: selected => {assert.equal(selected, meal); calls.push('respond');} });
  vm.runInContext(section(planner, 'function dinnerNext(', '\nfunction dinnerNextMarkup('), context);
  context.dinnerNext();
  assert.equal(context.responseReceipt, '');
  assert.deepEqual(calls, ['respond','scroll','focus']);
});

test('landing pins Join or Sign in to join directly below its pre-join disclosure; unavailable invites stay neutral', () => {
  const context = vm.createContext({ escape, credential: '', inviteError: '', invite: '11111111-1111-4111-8111-111111111111', dinnerPhotoMarkup: () => '',
    invitationPreview: baseMeal({ restaurant: 'Cedar', guests: ['Private peer'], groups: ['PRIVATE_GROUP'],
      selectedTime: first, joinedCount: 987 }) });
  loadMealLabels(context);
  vm.runInContext(fs.readFileSync('planner-social.js', 'utf8'), context);
  vm.runInContext(section(mobile, 'function invitationLanding(', '\nasync function loadInvitation('), context);
  for (const credential of ['', 'signed-in']) {
    context.credential = credential;
    const html = context.invitationLanding(), pinned = bars(html);
    assert.equal(pinned.length, 1);
    assert.equal(primaryCount(html), 1);
    assert.match(html, /An invitation from Chloe[\s\S]*Dinner[\s\S]*Cedar[\s\S]*Toronto/);
    assert.match(pinned[0], /<p>By joining, you and Chloe become connections\. Either of you can remove this any time\.<\/p><button/);
    assert(pinned[0].includes('>' + (credential ? 'Join' : 'Sign in to join') + '</button>'));
    assert.match(pinned[0], credential ? /data-action="social-join"/ : /data-action="choose-signin"/);
    assert.doesNotMatch(html, /Private peer|PRIVATE_GROUP|987|2026|23:00|Going|attendees|attendance/);
    if (!credential) assert.match(html, /Sign in with Google or Microsoft to join\. Your host sees your name; nobody sees your calendar\./);
  }
  context.invitationPreview.cancelled = true;
  assert.match(context.invitationLanding(), /This dinner was cancelled/);
  assert.equal(bars(context.invitationLanding()).length, 0);
  context.inviteError = 'This invite is unavailable.';
  assert.match(context.invitationLanding(), /Invitation unavailable[\s\S]*This invite is unavailable\./);
  assert.equal(bars(context.invitationLanding()).length, 0);
  context.inviteError = ''; context.invitationPreview = null;
  assert.match(context.invitationLanding(), /Opening your invitation/);
  assert.equal(bars(context.invitationLanding()).length, 0);
});

test('layout measures the active bar including wrapped copy, and a modal replaces the landing owner', () => {
  const heights = [], observed = [];
  let disconnects = 0;
  const landing = { getBoundingClientRect: () => ({ height: 180.5 }) };
  const response = { getBoundingClientRect: () => ({ height: 85 }) };
  const context = vm.createContext({ root: { querySelector: () => landing },
    panel: { open: false, querySelector: () => response }, window: { ResizeObserver: true },
    document: { documentElement: { style: { setProperty: (name, value) => heights.push([name, value]) } } },
    ResizeObserver: class { constructor(callback) { this.resize = callback; } observe(node) { observed.push(node); } disconnect() { disconnects++; } },
  });
  vm.runInContext(section(mobile, 'let pinnedActionObserver;', '\nfunction invitationLanding('), context);
  context.syncPinnedActionLayout();
  assert.deepEqual(heights.at(-1), ['--pinned-action-height', '181px']);
  context.panel.open = true;
  context.syncPinnedActionLayout();
  assert.deepEqual(heights.at(-1), ['--pinned-action-height', '85px']);
  assert.deepEqual(observed, [landing, response]);
  assert.equal(disconnects, 1);
  assert.match(css, /\.pinned-action\{position:fixed;left:0;right:0;bottom:0/);
  assert.match(css, /\.pinned-action\{[^}]*env\(safe-area-inset-bottom\)/);
  assert.match(css, /\.pinned-action button:focus-visible\{outline:3px/);
  assert.match(css, /#panel:has\(\.pinned-action\)\{padding-bottom:calc\(var\(--pinned-action-height/);
  assert.match(css, /body:has\(\.invite-response-action\) footer\{padding-bottom:[^}]+!important\}/);
  assert.match(css, /body:has\(#panel\[open\]\) \.invite-response-action,[\s\S]*\.dock\{display:none\}/);
  assert.match(css, /#panel:has\(\.guest-response,\.wizard\) \.dinner-action\{display:none\}/);
  assert.equal((section(mobile, 'function openPlan(', '\nfunction validatePlanStep(').match(/class="sticky-actions"/g) || []).length, 1);
});
