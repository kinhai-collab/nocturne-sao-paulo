const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { renderDinner, baseMeal, first, section, escape, planner, mobile, calendar } = require('./helpers/dinner-render.cjs');
const social = fs.readFileSync('planner-social.js', 'utf8');
const text = html => html.replace(/<[^>]*>/g, '').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const facts = html => html.match(/<div class="dinner-fact-row"[\s\S]*?<\/div>/)[0];
const who = html => html.match(/<section id="dinner-who"[\s\S]*?<\/section>/)[0];

test('PS1/PS4/PS5: host and guest facts and Who stay private at every dinner stage', () => {
  const stages = [{}, { selectedTime: first }, { selectedTime: first, restaurants: [] },
    { selectedTime: first, restaurant: 'Cedar 8' },
    ...['Booked', 'Confirmed', 'In-person booking only'].map(status => ({ selectedTime: first, restaurant: 'Cedar 8', status })),
    { cancelled: true }, { selectedTime: '2026-01-01T23:00:00.000Z', restaurant: 'Cedar 8' }];
  for (const organizer of [true, false]) for (const stage of stages) {
    const meal = baseMeal({ organizer, hostName: 'Chloe PrivateSurname', location: 'District 9',
      guests: ['PRIVATE_ROSTER', 'OTHER_PLANNED_NAME'], attending: ['PRIVATE_MANUAL'],
      attendanceResponses: [{ name: 'Allowed name', attendance: 'going' },
        { name: 'PRIVATE_MAYBE', attendance: 'maybe' }, { name: 'PRIVATE_DECLINE', attendance: 'declined' }], ...stage });
    for (const field of ['responses', 'joinedCount']) Object.defineProperty(meal, field, { get() { assert.fail('Read ' + field); } });
    const html = renderDinner(meal), row = facts(html), names = who(html);
    assert.match(row, /Hosted by Chloe/);
    assert.doesNotMatch(row, /PrivateSurname|PRIVATE_|OTHER_PLANNED_NAME|vote|decline|answer|attendance/i);
    assert.match(row, meal.selectedTime ? /data-dinner-date>[^<]*\d/ : /Date to be decided/);
    if (organizer) {
      assert.match(row, /2 planned guests/);
      assert.match(names, /PRIVATE_ROSTER[\s\S]*OTHER_PLANNED_NAME/);
      assert.doesNotMatch(names, /Allowed name|PRIVATE_MAYBE|PRIVATE_DECLINE/);
    } else {
      assert.doesNotMatch(text(row), /\d+\s+(planned|guests?|attendees?|going|responses?|of)\b|planned guests|pending|(?:going|responses?|attendees?)\s*[:(]?\s*\d+|\d+\s*\/\s*\d+/i);
      assert.doesNotMatch(html, /PRIVATE_ROSTER|OTHER_PLANNED_NAME|PRIVATE_MANUAL|PRIVATE_MAYBE|PRIVATE_DECLINE|planned guests|confirmed attendees|\d+ votes/);
      assert.doesNotMatch(names, /count|decline|pending|attendance|attendees/i);
      assert.equal(names.includes('Allowed name'), Boolean(meal.selectedTime && meal.restaurant));
      assert.doesNotMatch(names, /Allowed name<\/p>.*Going/);
    }
  }
});

test('PS1: restaurant, place and host digits render verbatim for hosts and guests', () => {
  for (const organizer of [true, false]) {
    const meal = baseMeal({ organizer, hostName: 'Chloe20 PrivateSurname', location: 'District 9',
      restaurant: 'Restaurant 20 Victoria' });
    const row = facts(renderDinner(meal));
    assert.match(row, /<span>Restaurant 20 Victoria<\/span>/);
    assert.match(row, /Hosted by Chloe20<\/span>/);
    assert.match(facts(renderDinner({ ...meal, restaurant: '' })), /<span>District 9<\/span>/);
  }
});

test('PS1: host planned count uses singular, plural and no zero count', () => {
  for (const [guests, expected] of [[[], null], [['Alex'], '1 planned guest'],
    [['Alex', 'Sam'], '2 planned guests'], [['Alex', 'Alex'], '1 planned guest']]) {
    const row = facts(renderDinner(baseMeal({ organizer: true, guests })));
    if (expected) assert(row.includes('<span>' + expected + '</span>'));
    else assert.doesNotMatch(row, /planned guests?/);
  }
});

test('PS2/PS3: jump anchors target stable focusable sections and are never pinned', () => {
  for (const organizer of [true, false]) for (const cancelled of [true, false]) {
    const html = renderDinner(baseMeal({ organizer, cancelled }));
    const nav = html.match(/<nav class="dinner-jumps[\s\S]*?<\/nav>/)[0];
    const links = [...nav.matchAll(/href="#([^"]+)"/g)].map(match => match[1]);
    assert.deepEqual(links, ['dinner-who', 'dinner-when', 'dinner-where']);
    for (const id of links) {
      assert.equal((html.match(new RegExp('id="' + id + '"', 'g')) || []).length, 1);
      assert.match(html, new RegExp('<section id="' + id + '"[^>]*tabindex="-1"'));
    }
    assert.doesNotMatch(nav, /pinned|sticky|aria-current/);
    assert.equal((html.match(/\bpinned-action\b/g) || []).length, cancelled ? 0 : 1);
  }
  let handler, prevented = false, scrolled = false, focused = false;
  const target = { scrollIntoView() { scrolled = true; }, focus() { focused = true; } };
  const context = vm.createContext({ document: { addEventListener(_, fn) { handler = fn; } },
    panel: { querySelector(selector) { assert.equal(selector, '#dinner-who'); return target; } } });
  vm.runInContext(section(planner, "document.addEventListener('click', event=>{", "\npanel.addEventListener('submit'"), context);
  handler({ target: { closest: () => ({ tagName: 'A', getAttribute: () => '#dinner-who' }) }, preventDefault() { prevented = true; } });
  assert(prevented && scrolled && focused, 'Keyboard-activated links move focus without replacing the dinner URL');
});

function homeHarness(meals = []) {
  const settingsButton = {}, storage = new Map();
  const context = vm.createContext({ escape, URL, URLSearchParams, Intl, Date,
    credential: 'session', state: { meals, wishes: [], people: [], busy: [] }, view: 'dashboard',
    restoringSignIn: false, invite: null, provider: 'google', root: { innerHTML: '', querySelector: () => null }, panel: { open: false },
    document: { querySelector: () => settingsButton, querySelectorAll: () => [] },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    readPlanDraft: () => null, syncPinnedActionLayout() {}, savedSegment: 'places', writePlannerRoute() {}, calendarSettingsMarkup: () => '',
    calendarOnboardingMarkup: () => '', card: () => '<article>Dinner</article>', isPolling: () => false,
    syncGuideSaves() {}, maps: () => '#',
  });
  vm.runInContext(fs.readFileSync('planner-private.js','utf8'), context);
  vm.runInContext(social, context);
  vm.runInContext(section(planner, 'function dashboard(', '\nfunction timeZoneSelector('), context);
  return context;
}

test('OB1/OB3/OB4: first-run home has Plan a dinner and Open it, with no social or calendar prompts', () => {
  const context = homeHarness();
  context.render();
  const html = context.root.innerHTML;
  assert.match(html, /class="primary" data-action="new">Plan a dinner/);
  assert.match(html, /Have an invitation link\?[\s\S]*data-action="open-invite">Open it/);
  assert.doesNotMatch(html, /friends|groups|contacts|calendar|Next Dinner Date/i);
  assert.match(context.settings(), /data-action="social-home">Friends & groups/);
  context.state.meals = [baseMeal({ organizer: false })];
  context.render();
  assert.doesNotMatch(context.root.innerHTML, /first-dinner|Have an invitation link/);
  assert.match(context.root.innerHTML, /aria-label="Next up"/);
  let handler, planned = false, opened = false;
  Object.assign(context, { document: { addEventListener(_, fn) { handler = fn; } },
    chooseFlow() { planned = true; }, openInviteForm() { opened = true; } });
  vm.runInContext(section(planner, "document.addEventListener('click', event=>{", "\npanel.addEventListener('submit'"), context);
  for (const action of ['new', 'open-invite']) handler({ target: { closest: selector => selector === 'button' ? { dataset: { action } } : null } });
  assert(planned && opened);
});

test('OB1: pasted URLs, UUIDs and shipped compact links validate locally before routing', () => {
  const routed = [];
  const context = vm.createContext({ URL, URLSearchParams, atob, openInvitation: code => routed.push(code) });
  vm.runInContext(social, context);
  vm.runInContext(section(mobile, 'function pastedInviteCode(', '\nasync function loadInvitation('), context);
  const code = '11111111-1111-4111-8111-111111111111';
  const compact = Buffer.from(code.replaceAll('-', ''), 'hex').toString('base64url');
  const input = { value: '', attrs: {}, focus() {}, setAttribute(key, value) { this.attrs[key] = value; }, removeAttribute(key) { delete this.attrs[key]; } };
  const error = {};
  const form = { querySelector: selector => selector === '[name=invitation]' ? input : error };
  for (const value of ['', 'hello', 'https://example.test/planner.html', 'javascript:alert(1)',
    'https://example.test/#invite=not-a-code', 'https://user:password@example.test/#invite=' + code, code + 'junk']) {
    input.value = value;
    context.submitInviteForm(form);
    assert.equal(routed.length, 0);
    assert.equal(input.attrs['aria-invalid'], 'true');
    assert.equal(error.textContent, 'Enter a full invitation link or invite code.');
  }
  for (const value of [code, '  ' + code + '  ', 'https://example.test/planner.html#invite=' + code,
    compact, 'https://example.test/i.html?code=' + compact]) {
    input.value = value;
    context.submitInviteForm(form);
    assert.equal(routed.at(-1), code);
    assert.equal(error.textContent, '');
    assert(!input.attrs['aria-invalid']);
  }
});

test('ES1/ES2: connections lead with shipped suggestions; empty groups use the right first step', () => {
  const context = homeHarness();
  let html = context.friendsGroupsMarkup();
  assert.match(html, /When someone joins a dinner from your link, you two become dinner connections/);
  assert.match(html, /My connections[\s\S]*data-action="new">Plan a dinner/);
  assert.match(html, /Saved groups[\s\S]*Only you can see your groups[\s\S]*Groups are made from your connections[\s\S]*data-action="new">Plan a dinner/);
  assert.doesNotMatch(html, /data-action="social-group-create"/);
  vm.runInContext("socialData.suggestions=[{id:'11111111-1111-4111-8111-111111111111',name:'Suggested name'}];", context);
  html = context.friendsGroupsMarkup();
  assert(html.indexOf('Suggested name') < html.indexOf('My connections'));
  assert.match(html, /only if you both confirm[\s\S]*expire after 90 days/);
  assert.match(html, /social-suggestion-confirm[\s\S]*social-suggestion-dismiss/);
  assert.doesNotMatch(html.split('<h3>My connections</h3>')[1].split('<h3>Saved groups</h3>')[0], /data-action="new"/);
  vm.runInContext("socialData.connections=[{id:'11111111-1111-4111-8111-111111111111',name:'Connection'}];", context);
  assert.match(context.friendsGroupsMarkup(), /data-action="social-group-create"[^>]*>New group/);
});

test('ES3/ES4: saved places have an add action and shortlist guidance, with no import or find-friends prompts', () => {
  const context = homeHarness();
  context.credential='';
  const html = context.wishlist();
  assert.match(html, /data-action="wish-new">Add a restaurant/);
  assert.match(html, /save restaurants from the restaurant shortlist/);
  assert.match(html, /Saved on this device/);
  const sources = [planner, mobile, social, calendar, fs.readFileSync('planner.html', 'utf8')].join('\n');
  assert.doesNotMatch(sources, /contacts? import|import (?:your )?contacts|find friends|address[ -]book|navigator\.contacts/i);
});

function calendarHarness(storage = new Map(), meals = [], connected = false) {
  let renders = 0, removed = 0;
  const context = vm.createContext({ credential: 'session', calendarAccount: {}, state: { meals }, connectedCalendars: () => connected ? [{}] : [],
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    document: { querySelectorAll: () => [{ remove() { removed++; } }] }, render() { renders++; } });
  vm.runInContext(section(calendar, 'const calendarOnboardingKey', '\nfunction calendarSettingsMarkup('), context);
  return { context, storage, renders: () => renders, removed: () => removed };
}

test('OB2/OB4: optional calendar offer starts after hosted or joined dinner and appears once per device', () => {
  const h = calendarHarness();
  assert.equal(h.context.calendarOnboardingMarkup(), '');
  assert.equal(h.storage.size, 0);
  for (const organizer of [true, false]) {
    const storage = new Map(), firstView = calendarHarness(storage, [baseMeal({ organizer })]);
    const html = firstView.context.calendarOnboardingMarkup();
    assert.match(html, /Connecting is optional[\s\S]*free\/busy only/);
    assert.match(html, /Not now/);
    assert.equal(firstView.context.calendarOnboardingMarkup(), html, 'Rerenders keep the current offer stable');
    assert.equal(storage.get('enkai-calendar-offer-seen'), '1');
    assert.equal(calendarHarness(storage, [baseMeal()]).context.calendarOnboardingMarkup(), '', 'Reload does not offer again');
    firstView.context.dismissCalendarOnboarding();
    assert.equal(firstView.removed(), 1);
    assert.equal(firstView.renders(), 1);
    assert.equal(firstView.context.calendarOnboardingMarkup(), '');
  }
  const connectedView = calendarHarness(new Map(), [baseMeal()], true);
  assert.equal(connectedView.context.calendarOnboardingMarkup(), '');
  assert.equal(connectedView.storage.size, 0);
});

test('OB2: prompt, Settings and privacy page agree about free/busy, storage and deletion', () => {
  const html = calendarHarness(new Map(), [baseMeal()]).context.calendarOnboardingMarkup();
  const privacy = fs.readFileSync('privacy.html', 'utf8');
  const context = vm.createContext({ calendarAccount: null, calendarNames: { google: 'Google', microsoft: 'Outlook' } });
  vm.runInContext(section(calendar, 'function calendarSettingsMarkup(', '\nfunction showCalendarSettings('), context);
  for (const source of [html, context.calendarSettingsMarkup(), privacy]) {
    assert(source.includes("free/busy only: it reads only when you're busy (event start and end times and your own busy/response status), never event titles, descriptions, locations or other attendees"));
  }
  for (const source of [html, privacy]) {
    assert.match(source, /conflict details are not saved in the Enkai database/i);
    assert.match(source, /calendar account email, provider identifier, connection status[,]? and encrypted refresh credential/);
    assert.match(source, /Disconnect in Settings to remove Enkai’s stored calendar credential; existing calendar events remain/);
    assert.match(source, /event identifiers and sync status/i);
    assert.match(source, /deleted after the dinner|deletes it after the dinner/);
  }
  assert.doesNotMatch(privacy, /overlapping event titles|Individual poll choices are visible to the organizer|organizer can see each guest/);
  assert.match(planner, /\$\{calendarOnboardingMarkup\(\)\}[\s\S]*\$\{calendarDinnerMarkup\(meal\)\}/);
});

test('OB2: storage failures still allow an offer to be dismissed for this page', () => {
  const h = calendarHarness(new Map(), [baseMeal()]);
  h.context.localStorage = { getItem() { throw Error('unavailable'); }, setItem() { throw Error('unavailable'); } };
  assert.match(h.context.calendarOnboardingMarkup(), /Connect calendar/);
  h.context.dismissCalendarOnboarding();
  assert.equal(h.context.calendarOnboardingMarkup(), '');
});
