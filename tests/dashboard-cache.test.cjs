const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHash, webcrypto} = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');
const {section, planner, baseMeal, finalPlan} = require('./helpers/dinner-render.cjs');

const source = fs.readFileSync('dinner-state.js', 'utf8');
const prefix = 'enkai-dashboard-v1:';
const hour = 3_600_000;
const cap = 150 * 1024;
const keyFor = token => prefix + createHash('sha256').update(token).digest('hex').slice(0, 32);
const handle = '11223344-5566-7788-99aa-bbccddeeff00';

function webStorage() {
  const entries = new Map();
  return {
    writes: 0,
    get length() { return entries.size; },
    key: i => [...entries.keys()][i] ?? null,
    getItem: key => entries.get(key) ?? null,
    setItem(key, value) { this.writes++; entries.set(key, String(value)); },
    removeItem: key => entries.delete(key),
  };
}

function harness(crypto = webcrypto) {
  let now = Date.parse('2026-12-11T12:00:00Z');
  class Clock extends Date { static now() { return now; } }
  const localStorage = webStorage(), sessionStorage = webStorage();
  const context = vm.createContext({window: {}, finalPlan, crypto, TextEncoder, Date: Clock, localStorage, sessionStorage});
  vm.runInContext(source, context);
  vm.runInContext(section(planner, 'function goingSummary(', '\nfunction dinnerAvatarRow('), context);
  const api = context.window.EnkaiDashboardCache;
  let saved = null;
  const cache = {
    ...api,
    selectSession(token, persistent) {
      saved = {token, persistent};
      return api.selectSession(token, persistent, () => saved);
    },
    save(meals, token = saved?.token) { return api.save(meals, token); },
  };
  return {cache, localStorage, sessionStorage, advance: ms => { now += ms; }, changeStoredSession: value => { saved = value; }};
}
const plain = value => JSON.parse(JSON.stringify(value));
const dinner = (overrides = {}) => baseMeal({organizer: true, restaurant: 'Sushi House',
  selectedTime: '2026-12-12T19:00:00Z', version: 4, ...overrides});

test('cache contains only dashboard fields and the five drawn avatars with total counts', async () => {
  const {cache, localStorage} = harness();
  const secret = 'PRIVATE_DETAIL', url = 'https://example.test/signed-avatar?secret=123';
  const meal = dinner({
    calendarSync: {status: 'confirmed', eventId: secret, eventLink: url}, hostProfile: handle, hostName: 'Chloe Nguyen',
    invite: secret, photo: {url}, photoUrl: url, signedUrl: url, bio: secret, foodBio: secret,
    diet: secret, email: 'private@example.test', myVote: {attendance: 'going', comment: secret},
    authorization: secret, token: secret, attending: [secret], responses: [secret], times: [secret],
    venues: [{name: 'Sushi House', placeId: 'ChIJ123', photoUrl: url, notes: secret}],
    guests: ['Pat', 'Finn', 'PRIVATE_OVERFLOW', 'Pat'],
    attendanceResponses: [
      {name: 'Mara', attendance: 'going', profileHandle: handle, bio: secret, photoUrl: url},
      {name: 'private@example.test', attendance: 'going', profileHandle: url}, {name: secret, attendance: 'maybe'},
      {name: secret, attendance: 'going', needsReconfirmation: true},
    ],
  });
  await cache.selectSession('persistent-token', true);
  await cache.save([meal]);
  const raw = localStorage.getItem(keyFor('persistent-token'));
  assert.doesNotMatch(raw, /PRIVATE_|https?:|@|persistent-token|"(?:invite|myVote|bio|email|diet|attendanceResponses|calendarSync|token|photoUrl)"|Nguyen/);
  const {meals: [stored], ...envelope} = JSON.parse(raw);
  assert.deepEqual(Object.keys(envelope).sort(), ['owner', 'savedAt', 'v']);
  assert.deepEqual(Object.keys(stored).sort(), [
    'id', 'version', 'title', 'selectedTime', 'timeZone', 'duration', 'restaurant', 'restaurants',
    'location', 'status', 'organizer', 'cancelled', 'hostRemoved', 'hostName', 'hostProfile', 'needsReply',
    'hasPhoto', 'venues', 'dashboardGuests',
  ].sort());
  assert.deepEqual(stored.venues, [{name: 'Sushi House', placeId: 'ChIJ123'}]);
  assert.deepEqual(stored.dashboardGuests, {going: 3, invited: 3, avatars: [
    {name: 'Chloe', handle, status: 'Host'}, {name: 'Mara', handle, status: 'Going'},
    {name: 'Enkai member', status: 'Going'}, {name: 'Pat', status: 'Invited'}, {name: 'Finn', status: 'Invited'},
  ]});
  assert.deepEqual(plain(cache.dashboardCacheSnapshot(cache.read())), [stored]);
  const poll = dinner({restaurant: '', restaurants: ['Cedar', url], selectedTime: null,
    hostRemoved: true, guests: ['Private invitee'], hostProfile: handle, attendanceResponses: meal.attendanceResponses});
  const [projected] = cache.dashboardCacheSnapshot([poll]);
  assert.deepEqual(plain(projected.restaurants), ['Cedar']);
  const voted = {...poll, restaurants:['Cedar','Elm'], photoRestaurant:'Elm'};
  const leaderSnapshot = cache.dashboardCacheSnapshot([voted]);
  assert.equal(leaderSnapshot[0].photoRestaurant, 'Elm');
  assert.equal(cache.matchesSnapshot([{...voted, photoRestaurant:'Cedar'}], leaderSnapshot), false);
  assert.equal(cache.dashboardCacheSnapshot([{...poll, photoRestaurant:url}])[0].photoRestaurant, undefined);
  assert.deepEqual(plain(projected.dashboardGuests), {going: 0, invited: 0, avatars: []});
  assert.equal(projected.hostProfile, '');
});

test('the cap is measured in UTF-8 bytes, keeps upcoming and undated dinners, and trims oldest past first', async () => {
  const {cache, localStorage} = harness();
  const meal = (id, date, title) => dinner({id, selectedTime: date, title});
  const title = '餐'.repeat(20_000);
  const meals = [meal('old', '2025-01-01', title), meal('upcoming', '2027-02-01', title),
    meal('undated', '', 'New poll'), meal('recent', '2026-12-01', title)];
  await cache.selectSession('one', true);
  await cache.save(meals);
  const key = keyFor('one'), raw = localStorage.getItem(key);
  assert.ok(Buffer.byteLength(raw) <= cap);
  assert.deepEqual(JSON.parse(raw).meals.map(m => m.id), ['upcoming', 'undated', 'recent']);
  await cache.save(meals);
  assert.equal(localStorage.writes, 1, 'the trimmed projection is stable too');
  await cache.save([meal('oversize', '2027-03-01', '餐'.repeat(cap / 3 + 1))]);
  assert.equal(localStorage.getItem(key), raw, 'oversized upcoming meals skip the write');
});

test('snapshot comparisons repaint live display text omitted from storage', () => {
  const {cache} = harness();
  const clean = dinner({bio: 'private@example.test', photoUrl: 'assets/photo.jpg'});
  const displayed = cache.dashboardCacheSnapshot([clean]);
  assert.equal(cache.matchesSnapshot([clean], displayed), true, 'unused fields do not force a repaint');
  assert.equal(cache.matchesSnapshot([{...clean, title: 'Changed title'}], displayed), false);
  for (const meal of [
    dinner({title: 'Dinner for private@example.test'}),
    dinner({location: 'https://example.test/restaurant'}),
    dinner({guests: ['private@example.test']}),
  ]) {
    const saved = cache.dashboardCacheSnapshot([meal]);
    assert.equal(cache.matchesSnapshot([meal], saved), false);
    assert.doesNotMatch(JSON.stringify(saved), /example\.test|redacted/i);
  }
});

test('separate session hashes isolate accounts and remove leftovers from both storage tiers', async () => {
  const {cache, localStorage, sessionStorage} = harness();
  localStorage.setItem('unrelated', 'keep');
  await cache.selectSession('first', true);
  await cache.save([dinner({id: 'first-dinner'})]);
  const raw = localStorage.getItem(keyFor('first'));
  assert.equal(JSON.parse(raw).owner, keyFor('first').slice(prefix.length));
  assert.equal(sessionStorage.length, 0);
  assert.equal(cache.hasEntries(), true);
  sessionStorage.setItem(keyFor('abandoned'), raw);
  await cache.selectSession('second', false);
  assert.equal(cache.read(), null);
  assert.equal(cache.hasEntries(), false);
  await cache.save([dinner({id: 'second-dinner'})]);
  assert.ok(sessionStorage.getItem(keyFor('second')));
  assert.equal(localStorage.getItem(keyFor('second')), null);
  assert.equal(localStorage.getItem('unrelated'), 'keep');

  localStorage.setItem(keyFor('leftover'), raw);
  sessionStorage.setItem(keyFor('second'), raw); // A different owner's valid payload in this session's slot.
  assert.equal(cache.read(), null);
  assert.equal(cache.hasEntries(), false);
  assert.equal(localStorage.getItem('unrelated'), 'keep');
  await cache.save([dinner()]);
  assert.ok(sessionStorage.getItem(keyFor('second')), 'the current session can recover after a mismatched entry');
  await cache.selectSession('second', true);
  assert.equal(sessionStorage.length, 0, 'switching persistence for the same token clears the old tier');
});

test('unchanged refreshes skip writes, entries expire after seven days, and changed projection is saved', async () => {
  const {cache, localStorage, advance} = harness();
  const meal = dinner();
  await cache.selectSession('one', true);
  await cache.save([meal]);
  const key = keyFor('one'), original = localStorage.getItem(key);
  advance((6 * 24 + 23) * hour);
  assert.equal(cache.read()[0].id, meal.id);
  await cache.save([{...meal, myVote: {comment: 'different private detail'}}]);
  assert.equal(localStorage.writes, 1);
  assert.equal(localStorage.getItem(key), original);
  advance(hour + 1000);
  assert.equal(cache.read(), null);
  assert.equal(localStorage.getItem(key), null);
  await cache.save([meal]);
  await cache.save([{...meal, title: 'New title'}]);
  assert.equal(cache.read()[0].title, 'New title');
  assert.equal(localStorage.writes, 3);
});

test('clear and a newer selection prevent pending digests from reading or writing for the old session', async () => {
  const pending = [];
  const {cache, localStorage, sessionStorage} = harness({subtle: {digest: (algorithm, input) =>
    new Promise(resolve => pending.push(async () => resolve(await webcrypto.subtle.digest(algorithm, input))))}});
  const first = cache.selectSession('old', true);
  const oldWrite = cache.save([dinner({id: 'old'})]);
  const second = cache.selectSession('new', false);
  const newWrite = cache.save([dinner({id: 'new'})]);
  await pending[1]();
  await Promise.all([second, newWrite]);
  await pending[0]();
  await Promise.all([first, oldWrite]);
  assert.equal(localStorage.length, 0);
  assert.equal(JSON.parse(sessionStorage.getItem(keyFor('new'))).meals[0].id, 'new');
  const late = cache.selectSession('late', true);
  const lateWrite = cache.save([dinner()]);
  cache.clear();
  await pending[2]();
  await Promise.all([late, lateWrite]);
  assert.equal(cache.hasEntries(), false);
});

test('no session, malformed storage, and unavailable Web Crypto all take the cold path', async () => {
  const {cache, localStorage} = harness();
  await cache.save([dinner()]);
  assert.equal(cache.hasEntries(), false);
  await cache.selectSession('active', true);
  for (const raw of ['not JSON', JSON.stringify({v: 1, owner: keyFor('active').slice(prefix.length),
    meals: [], savedAt: Date.parse('2027-01-01')})]) {
    localStorage.setItem(keyFor('active'), raw);
    assert.equal(cache.read(), null);
    assert.equal(cache.hasEntries(), false);
  }
  const unavailable = harness({});
  unavailable.localStorage.setItem(keyFor('other'), 'leftover');
  await unavailable.cache.selectSession('token', true);
  await unavailable.cache.save([dinner()]);
  assert.equal(unavailable.cache.read(), null);
  assert.equal(unavailable.cache.hasEntries(), false);
});

test('pending hashes and late saves respect session changes made by another tab', async () => {
  for (const replacement of [null, {token: 'other', persistent: true}, {token: 'original', persistent: false}]) {
    let release;
    const {cache, localStorage, sessionStorage, changeStoredSession} = harness({subtle: {digest: (algorithm, input) =>
      new Promise(resolve => { release = async () => resolve(await webcrypto.subtle.digest(algorithm, input)); })}});
    const selection = cache.selectSession('original', true);
    const write = cache.save([dinner()], 'original');
    localStorage.setItem(keyFor('original'), 'old');
    changeStoredSession(replacement);
    const successor = replacement?.persistent ? localStorage : sessionStorage;
    if (replacement) successor.setItem(keyFor(replacement.token), 'new session cache');
    await release();
    await Promise.all([selection, write]);
    assert.equal(cache.read(), null);
    assert.equal(localStorage.getItem(keyFor('original')), null);
    if (replacement) assert.equal(successor.getItem(keyFor(replacement.token)), 'new session cache');
  }
  const {cache, localStorage, changeStoredSession} = harness();
  await cache.selectSession('original', true);
  await cache.save([dinner()], 'intermediate-provider-credential');
  assert.equal(cache.hasEntries(), false);
  await cache.save([dinner()], 'original');
  changeStoredSession({token: 'other', persistent: true});
  localStorage.setItem(keyFor('other'), 'new session cache');
  await cache.save([dinner({title: 'late list'})], 'original');
  assert.equal(localStorage.getItem(keyFor('original')), null);
  assert.equal(localStorage.getItem(keyFor('other')), 'new session cache');

  await cache.selectSession('final', true);
  const write = localStorage.setItem.bind(localStorage);
  localStorage.setItem = (key, raw) => {
    changeStoredSession(null); // Account deletion in another tab while this write is being applied.
    write(key, raw);
  };
  await cache.save([dinner()], 'final');
  assert.equal(localStorage.getItem(keyFor('final')), null);
});

test('restores delete corrupted payloads containing unexpected fields, links, image paths or email addresses', async () => {
  const {cache, localStorage} = harness();
  await cache.selectSession('active', true);
  await cache.save([dinner()]);
  const key = keyFor('active'), valid = localStorage.getItem(key);
  for (const change of [
    payload => { payload.email = 'private@example.test'; },
    payload => { payload.meals[0].profile = {url: 'https://example.test/photo'}; },
    payload => { payload.meals[0].title = 'assets/restaurants/spring-sushi-card.webp'; },
    payload => { payload.meals[0].location = '../storage/v1/object/photos/secret'; },
    payload => { payload.meals[0].restaurant = '/photos/signed?token=private'; },
    payload => { payload.meals[0].venues = [{name: 'Bistro', placeId: 'assets/avatar'}]; },
    payload => { payload.meals[0].dashboardGuests.avatars[0].name = 'headshot.JPEG'; },
    payload => { payload.meals[0].hostName = 'private@example.test'; },
  ]) {
    const payload = JSON.parse(valid);
    change(payload);
    localStorage.setItem(key, JSON.stringify(payload));
    assert.equal(cache.read(), null);
    assert.equal(localStorage.getItem(key), null);
  }
  const [projection] = cache.dashboardCacheSnapshot([dinner({title: 'assets/private-photo', location: 'avatars/profile.jpeg'})]);
  assert.equal(projection.title, '');
  assert.equal(projection.location, '');
  assert.equal(projection.timeZone, 'America/Toronto');
});
