const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { dashboardHarness, dinnerHarness, renderDinner, baseMeal } = require('./helpers/dinner-render.cjs');

const meal = (id, selectedTime, overrides = {}) => baseMeal({ id, title: id, selectedTime,
  restaurant: 'Cedar', status: 'Confirmed', organizer: true, ...overrides });
const ids = html => [...html.matchAll(/data-action="meal" data-id="([^"]+)"/g)].map(match => match[1]);
const group = (html, title) => html.match(new RegExp(`<section class="meal-group"><h2>${title}</h2>([\\s\\S]*?)</section>`))?.[1] || '';

test('R1: compact signed-in heading keeps planning beside the title and the draft below', () => {
  const h = dashboardHarness([meal('Dinner', '2026-12-04T00:00:00Z')], { draft: {} });
  h.render();
  assert.match(h.root.innerHTML, /<section class="compact-hero"><h1>Your dates<\/h1>\s*<button class="primary" data-action="new">Set up a date<\/button>\s*<button data-action="resume-plan">Continue your unfinished plan<\/button>/);
  for (const options of [{}, { credential: '' }]) {
    const empty = dashboardHarness([], options);
    empty.render();
    assert.match(empty.root.innerHTML, /<section class="hero"><h1>Your dates await/);
    assert.doesNotMatch(empty.root.innerHTML, /compact-hero/);
    assert.match(empty.root.innerHTML, options.credential === '' ? /Get started/ : /Set up a date/);
  }
});

test('only an empty signed-in dashboard offers account linking guidance and a Settings button', () => {
  const hint = "Don't see your dates? If you made them with another sign-in (like Outlook), link that account in Settings → Account to bring them here.";
  const button = '<button type="button" data-view="settings">Open Settings</button>';
  for (const [meals, credential, expected] of [
    [[], 'session', true], [[], '', false], [[meal('Dinner', null)], 'session', false],
  ]) {
    const h = dashboardHarness(meals, {credential});
    h.render();
    assert.equal(h.root.innerHTML.includes(hint), expected);
    assert.equal(h.root.innerHTML.includes(button), expected);
  }
});

test('R2/R3: earliest eligible Next up is unique; remaining dinners group and sort with stable undated order', () => {
  const h = dashboardHarness([
    meal('later', '2026-12-10T00:00:00Z'), meal('undated-B', null),
    meal('week-late', '2026-12-06T23:00:00Z'), meal('cancelled', '2026-12-03T13:00:00Z', { cancelled: true }),
    meal('poll', '2026-12-03T14:00:00Z', { restaurant: '' }),
    meal('past', '2026-12-02T00:00:00Z'), meal('undated-A', null),
    meal('next', '2026-12-03T15:00:00Z', { status: 'Unbooked' }),
    meal('week-early', '2026-12-04T00:00:00Z'),
    meal('needs-options', '2026-12-05T00:00:00Z', { restaurant: '', restaurants: [] }),
  ]);
  const html = h.dashboard();
  assert.equal((html.match(/class="next-up[ "]/g) || []).length, 1);
  assert.match(html, /data-id="next"[^>]*class="next-up/);
  assert.equal(ids(html).filter(id => id === 'next').length, 1);
  assert.deepEqual(ids(group(html, 'This week')), ['week-early', 'needs-options', 'week-late']);
  assert.deepEqual(ids(group(html, 'Later')), ['later']);
  assert.deepEqual(ids(group(html, 'Still planning')), ['poll', 'undated-B', 'undated-A']);
  assert.doesNotMatch(html, /<h2>(Reserved|Pending|Polling)<\/h2>/);
});

test('Next Up paints initials before loading profiles and ignores a replaced dashboard or session', () => {
  for (const change of ['none', 'dashboard', 'session']) {
    const h = dashboardHarness([meal('next', '2026-12-04T00:00:00Z')]);
    const dashboard = {isConnected:true}, frames = [], timers = [], loads = [];
    h.root.querySelector = selector => selector === '.compact-dashboard' ? dashboard : null;
    h.window = {requestAnimationFrame: fn => frames.push(fn)};
    h.setTimeout = fn => timers.push(fn);
    h.loadSocialProfiles = container => loads.push(container);
    h.render();
    assert.match(h.root.innerHTML, /dinner-avatars/);
    assert.equal(loads.length, 0);
    frames.shift()();
    assert.equal(loads.length, 0);
    if (change === 'dashboard') dashboard.isConnected = false;
    if (change === 'session') h.credential = 'another account';
    timers.shift()();
    assert.deepEqual(loads, change === 'none' ? [dashboard] : []);
  }
});

test('R3: Sunday night and Monday midnight use the dinner zone, including when now is already Monday in UTC', () => {
  const zone = { timeZone: 'America/Los_Angeles' };
  const h = dashboardHarness([
    meal('next', '2026-12-07T05:30:00Z', zone),
    meal('sunday', '2026-12-07T07:59:59Z', zone),
    meal('monday', '2026-12-07T08:00:00Z', zone),
    meal('tokyo-monday', '2026-12-07T06:00:00Z', { timeZone: 'Asia/Tokyo' }),
  ], { now: '2026-12-07T05:00:00Z' });
  const html = h.dashboard();
  assert.deepEqual(ids(group(html, 'This week')), ['tokyo-monday', 'sunday']);
  assert.deepEqual(ids(group(html, 'Later')), ['monday']);
  assert.match(h.card(h.state.meals[1]), />Sun, Dec 6 · 11:59 PM</);
  assert.match(h.card(h.state.meals[2]), />Mon, Dec 7 · 12:00 AM</);
});

test('Next Up is one labeled photo button with date, venue, area and people in reading order', () => {
  const dinner = meal('next', '2026-12-04T00:00:00Z', {title:'Book club', restaurant:'Spring Sushi', hasPhoto:true});
  const h = dashboardHarness([dinner], {guideVenue: () => ({image:'assets/restaurants/spring-sushi-photo-1.webp'})});
  const card = h.card(dinner, 'next-up');
  assert.match(card, /^<button type="button" data-action="meal" data-id="next"/);
  assert.equal((card.match(/<button\b/g) || []).length, 1);
  assert.match(card, /aria-label="[^"]*Book club[^"]*December 3[^"]*7:00 PM[^"]*Spring Sushi/);
  const body = card.slice(card.indexOf('>') + 1);
  assert.match(body, /<img\b[^>]*src="assets\/restaurants\/spring-sushi-photo-1.webp"[^>]*>/);
  assert.match(body, /loading="lazy"/);
  assert.doesNotMatch(body, /Google Maps|Reservation reconfirmed/);
  const copy = body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  assert.match(copy, /Next up Thu, Dec 3 · 7:00 PM Dinner · Spring Sushi Toronto .+1 going/);
  assert.match(body, /dinner-avatars[\s\S]+1 going/);
  assert.match(h.card({...dinner, organizer:false}, 'next-up'), /Needs your reply/);
  const noPhoto = dashboardHarness([dinner]).dashboard();
  assert.match(noPhoto, /class="next-up no-photo"/);
  assert.match(noPhoto, /🍣/u);
  assert.doesNotMatch(noPhoto, /<img|Google Maps/);
  const noNext = dashboardHarness([meal('poll', null), meal('no-place', '2026-12-04T00:00:00Z', { restaurant: '' })]).dashboard();
  assert.match(noNext, /Your next date will appear here once a time and restaurant are chosen/);
  assert.doesNotMatch(noNext, /<h2>This week|<h2>Later|class="next-up/);
});

test('the card and detail title name the meal shown on the destination clock and preserve custom titles', () => {
  for (const [selectedTime, clock, name] of [
    ['2026-12-04T15:30:00Z', '7:30 AM', 'Breakfast'],
    ['2026-12-04T20:30:00Z', '12:30 PM', 'Lunch'],
    ['2026-12-05T03:00:00Z', '7:00 PM', 'Dinner'],
    ['2026-12-05T06:30:00Z', '10:30 PM', 'Late-night snack'],
    [null, 'Date to be decided', 'Date'],
  ]) {
    const plan = meal('club', selectedTime, {title:'Book club', timeZone:'America/Los_Angeles'});
    const dashboard = dashboardHarness([plan]);
    const row = dashboard.card(plan);
    assert.ok(row.includes(clock));
    assert.ok(row.includes('<span class="t">' + name + ' · Book club</span>'));
    if (selectedTime) {
      const next = dashboard.card(plan, 'next-up');
      assert.ok(next.includes(clock));
      assert.ok(next.includes('<span class="t">' + name + ' · Cedar</span>'));
    }
    const detail = dinnerHarness(plan);
    detail.show = (_, body) => {
      assert.ok(body.includes('<h2 id="panel-title">' + name + ' · Book club</h2>'));
      assert.ok(body.includes(clock));
      assert.ok(body.includes('>Cancel ' + name.toLowerCase() + '</button>'));
    };
    detail.mealDetails(plan);
  }
});

test('R3: cancelled and past dinners remain in closed details with rows', () => {
  const html = dashboardHarness([meal('past', '2026-12-01T00:00:00Z'),
    meal('cancelled', '2026-12-04T00:00:00Z', { cancelled: true })]).dashboard();
  for (const [title, id] of [['Past meals', 'past'], ['Cancelled dates', 'cancelled']]) {
    const details = html.match(new RegExp(`<details([^>]*)><summary>${title}</summary>([\\s\\S]*?)</details>`));
    assert(details);
    assert.doesNotMatch(details[1], /\bopen\b/);
    assert.match(details[2], /class="dash-list"/);
    assert.match(details[2], /class="dash-row"/);
    assert.deepEqual(ids(details[2]), [id]);
  }
});

test('rows show a thumbnail, title, attendance descriptor, date and status in a single button', () => {
  const dinner = meal('book-club', '2026-12-04T00:00:00Z', { title: 'Book club dinner', restaurant:'Cedar Bistro', location: 'Toronto',
    guests: ['Private peer'], attending: ['Manual member'], hostName: 'Private host',
    joinedCount: 37, attendanceResponses: [{ name: 'Going peer', attendance: 'going' }],
    responses: [{ name: 'Private peer', vote: { times: ['PRIVATE_TIME'] } }], myVote: { attendance: 'going', times: [] } });
  const h = dashboardHarness([dinner], { invitations: [{ hostName: 'Private inviter', title: 'Invitation', invite: 'invitation-id' }] });
  for (const organizer of [true, false]) {
    const row = h.card({ ...dinner, organizer });
    assert.match(row, /^<button type="button" data-action="meal" data-id="book-club"/);
    assert.match(row, /aria-label="Dinner · Book club dinner, Thursday, December 3 at 7:00 PM, Cedar Bistro, Reservation reconfirmed"/);
    const body = row.slice(row.indexOf('>') + 1);
    assert.match(body, /dash-row-thumb[\s\S]+🥐[\s\S]+Thu, Dec 3 · 7:00 PM[\s\S]+Dinner · Book club dinner[\s\S]+French · Toronto · 2 going[\s\S]+class="pill">Reservation reconfirmed/);
    assert.equal((row.match(/<button\b/g) || []).length, 1);
    assert.doesNotMatch(row, /RSVP|Availability|Private|Manual member|peer|37|Host choice|time zone|<img|undefined/i);
  }
  assert.doesNotMatch(h.dashboard(), /Manual member|Private inviter|PRIVATE_TIME|37 going/);
  const guestCard = h.card({...dinner, organizer:false}, 'next-up');
  assert.match(guestCard, /Going peer/);
  assert.doesNotMatch(guestCard, /Private peer|Manual member|PRIVATE_TIME|\d+ invited/i);
  assert.match(h.card(dinner, 'next-up'), /2 going · 1 invited/);
  const tbd = h.card({ ...dinner, selectedTime: null, restaurant: '', restaurants: ['Cedar', 'Oak'] });
  assert.match(tbd, /Date to be decided/);
  assert.match(tbd, /Toronto · 1 invited/);
  assert.match(tbd, /aria-label="[^"]*Cedar · Oak/);
  assert.match(h.card({...dinner, selectedTime:null, organizer:false}), /Voting open/);
  const sparse = h.card(meal('unknown', null, {restaurant:'', restaurants:[], location:undefined}));
  assert.match(sparse, />Voting open</);
  assert.doesNotMatch(sparse, /undefined| · </);
  assert.match(h.card({ ...dinner, selectedTime: null, restaurant: '', restaurants: [] }), /Restaurant to be decided/);
  const unsafe = h.card({ ...dinner, id: 'x" onclick="bad', title: '<script>' });
  assert.doesNotMatch(unsafe, /<script>|data-id="x" onclick=/);
});

test('R4: own RSVP and availability status live on guest dinner details, with no new host line', () => {
  for (const [overrides, status] of [
    [{ selectedTime: '2026-12-05T23:00:00Z', restaurant: 'Cedar', myVote: { attendance: 'going' } }, 'Your RSVP: Going'],
    [{ selectedTime: '2026-12-05T23:00:00Z', restaurant: 'Cedar' }, 'Your RSVP: Not sent yet'],
    [{ selectedTime: '2026-12-05T23:00:00Z', restaurant: 'Cedar', myVote: { attendance: 'maybe', needsReconfirmation: true } }, 'Your RSVP: Please reconfirm'],
    [{ myVote: { times: [], restaurants: [] } }, 'Availability: Saved'],
    [{}, 'Availability: Not sent yet'],
  ]) {
    assert(renderDinner(baseMeal({ ...overrides, organizer: false })).includes(status));
    assert.doesNotMatch(renderDinner(baseMeal({ ...overrides, organizer: true })), /Your RSVP:|Availability:/);
  }
  assert.match(renderDinner(baseMeal({ timeZone: '' })), /needs to confirm the destination time zone/);
  assert.doesNotMatch(dashboardHarness().card(baseMeal({ timeZone: '' })), /time zone/);
});

test('R6/R7: Polls renders the same rows; CSS provides two columns, touch sizes and focus', () => {
  const dinner = meal('poll', null, { restaurant: '' });
  const h = dashboardHarness([dinner], { view: 'polls' });
  h.render();
  assert(h.root.innerHTML.includes(h.card(dinner,'poll')));
  assert.match(h.root.innerHTML, /Hosted by/);
  assert.match(h.root.innerHTML, /<div class="dash-list"><button type="button" data-action="meal" data-id="poll"/);
  assert.doesNotMatch(h.root.innerHTML, /dinner-card|next-up/);
  const css = fs.readFileSync('planner.css', 'utf8');
  assert.match(css, /@media\(min-width:900px\)[\s\S]*?\.dash-list\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.match(css, /\.dash-row\{[^}]*min-height:64px/);
  assert.match(css, /\.next-up\{[^}]*min-height:44px/);
  assert.match(css, /\.dash-row:focus-visible,\.next-up:focus-visible\{[^}]*outline:2px solid var\(--accent\)/);
  assert.match(css, /\.compact-dashboard \.meal-group>h2/);
});

test('row descriptors omit cuisine words already present in the location', () => {
  const h = dashboardHarness();
  const descriptor = (restaurant, location) => h.card(baseMeal({restaurant, location})).match(/dash-row-descriptor"[^>]*>([^<]*)</)[1];
  assert.equal(descriptor('', 'Home'), 'Home · Voting open');
  assert.equal(descriptor('', 'At HOME'), 'At HOME · Voting open');
  assert.equal(descriptor('Café Soleil', 'The Cafe District'), 'The Cafe District · Voting open');
  assert.equal(descriptor('Wine Bar', 'Barn Hill'), 'Bar · Barn Hill · Voting open');
});

test('compact pills and descriptors stay on one line while the title can use two lines', () => {
  const css = fs.readFileSync('planner.css', 'utf8');
  const declarations = selector => {
    const rule = css.match(new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\{([^}]+)\\}'));
    assert(rule, `Missing CSS rule: ${selector}`);
    return Object.fromEntries(rule[1].split(';').filter(Boolean).map(declaration => declaration.split(':').map(value => value.trim())));
  };
  for (const [selector, maxWidth] of [['.next-up .pill', '100%'], ['.dash-row .pill', '9.5rem']]) {
    const rule = declarations(selector);
    assert.equal(rule['white-space'], 'nowrap', selector);
    assert.equal(rule.overflow, 'hidden', selector);
    assert.equal(rule['text-overflow'], 'ellipsis', selector);
    assert.equal(rule['min-width'], '0', selector);
    assert.equal(rule['max-width'], maxWidth, selector);
  }
  assert.equal(declarations('.next-up .pill')['justify-self'], 'start');
  assert.equal(declarations('.next-up-copy')['justify-self'], 'start');
  assert.equal(declarations('.next-up-copy')['min-width'], '0');
  assert.equal(declarations('.dash-row-copy')['min-width'], '0');
  assert.match(declarations('.dash-row')['grid-template-columns'], /minmax\(0,1fr\)/);
  const title = declarations('.dash-row .t');
  assert.equal(title.display, '-webkit-box');
  assert.equal(title['-webkit-line-clamp'], '2');
  assert.notEqual(title['white-space'], 'nowrap');
  const copy = declarations('.dash-row .s');
  assert.equal(copy.display, 'block');
  assert.equal(copy['white-space'], 'nowrap');
  assert.equal(copy.overflow, 'hidden');
  assert.equal(copy['text-overflow'], 'ellipsis');
});

test('R9: all HTML assets and preview generator use the current cache version', () => {
  const visit = directory => fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (['.git', 'docs', 'node_modules', '.codex', 'www'].includes(entry.name)) return [];
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? visit(file) : file.endsWith('.html') ? [file] : [];
  });
  let versions = 0;
  for (const file of [...visit('.'), 'scripts/build_invite_previews.py']) {
    for (const [, version] of fs.readFileSync(file, 'utf8').matchAll(/\bv=(\d+)/g)) {
      assert.equal(version, '20261219', file);
      versions++;
    }
  }
  assert(versions > 100);
  assert.match(fs.readFileSync('planner.html', 'utf8'), /time-preferences\.js\?v=20261219/);
});
