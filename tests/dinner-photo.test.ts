import {strict as assert} from 'node:assert';
import {matchesRestaurantName, photoRestaurant, prepareDinnerList, resolveDinnerPhoto, savePlaceId, warmDinnerPlaceIds} from '../supabase/functions/_shared/dinner-photo.ts';
// A second module instance models an independent edge worker with its own memory.
import * as otherWorker from '../supabase/functions/_shared/dinner-photo.ts?other-worker';

const restaurant = 'Skyview Fusion Cuisine';
const placeId = 'ChIJ_test';
const exampleWebsite = 'https://restaurant.example/';
const firstPhoto = 'https://lh3.googleusercontent.com/first';
const secondPhoto = 'https://lh3.googleusercontent.com/second';

function dinner(overrides: Record<string, unknown> = {}) {
  return {
    id: crypto.randomUUID(),
    version: 4,
    xmin: '415',
    details: {
      restaurant, restaurants: [restaurant, 'Cedar Table'], location: '', timeZone: 'America/Toronto',
      venues: [] as {name: string; placeId: string}[], ...overrides,
    },
  };
}

function photos(displayName = restaurant) {
  return {
    displayName: {text: displayName}, websiteUri: exampleWebsite,
    photos: [
      {name: 'places/' + placeId + '/photos/tiny', widthPx: 120, heightPx: 80},
      {name: 'places/' + placeId + '/photos/first', widthPx: 1200, heightPx: 800},
      {name: 'places/' + placeId + '/photos/second', widthPx: 1000, heightPx: 600},
    ],
  };
}

function places(options: {ids?: (string | null)[]; displayName?: string; brokenPhoto?: string; noPhotos?: boolean;
  thirdPhoto?: boolean} = {}) {
  const calls: {url: URL; init: RequestInit}[] = [];
  const request = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({url, init});
    assert.equal(url.origin, 'https://places.googleapis.com');
    if (url.pathname === '/v1/places:searchText') {
      return Response.json({places: (options.ids ?? [placeId]).map(id => ({id}))});
    }
    if (url.pathname === '/v1/places/' + placeId) {
      const fields = new Headers(init.headers).get('X-Goog-FieldMask')?.split(',');
      const place = photos(options.displayName);
      if (options.noPhotos) place.photos = [];
      if (options.thirdPhoto) place.photos.push({name: 'places/' + placeId + '/photos/third', widthPx: 900, heightPx: 600});
      return Response.json(Object.fromEntries(Object.entries(place).filter(([key]) => fields?.includes(key))));
    }
    const media = ['/first/media', '/second/media', '/third/media'].find(path => url.pathname.endsWith(path));
    if (media) {
      if (media === '/' + options.brokenPhoto + '/media' || options.brokenPhoto === 'all' ||
          (options.brokenPhoto === 'first-two' && media !== '/third/media')) {
        return new Response(null, {status: 503});
      }
      return Response.json({photoUri: 'https://lh3.googleusercontent.com' + media.replace('/media', '')});
    }
    throw Error('Unexpected stub request ' + url.pathname);
  }) as typeof fetch;
  const websiteCalls: string[] = [];
  const website = async (url: string) => {
    websiteCalls.push(url);
    return {photo: {kind: 'website', url: exampleWebsite + 'food.jpg', source: url, authors: []}};
  };
  return {calls, request, website, websiteCalls};
}

type Member = {meal_id: string; restaurants: string[]};

function database(plan: ReturnType<typeof dinner>, members: Member[] = [], deniedRpc = '', otherPlans: ReturnType<typeof dinner>[] = []) {
  const stored = structuredClone(plan);
  const hooks: {beforeUpdate?: () => void} = {};
  const writes: {values: any; filters: [string, unknown][]}[] = [];
  const reservations: {name: string; args: unknown}[] = [];
  const db = {
    rpc(name: string, args?: unknown) {
      reservations.push({name, args});
      return Promise.resolve({data: name !== deniedRpc, error: null});
    },
    from(table: string) {
      assert(['meal_plans', 'meal_plan_members'].includes(table));
      const rows: any[] = table === 'meal_plans' ? [stored, ...otherPlans] : members;
      const filters: [string, unknown][] = [];
      const listFilters: [string, unknown[]][] = [];
      let update: any, single = false, fields = '';
      const query = {
        select(columns: string) { fields = columns; return query; },
        update(values: any) { update = values; return query; },
        eq(field: string, value: unknown) { filters.push([field, value]); return query; },
        in(field: string, values: unknown[]) { listFilters.push([field, values]); return query; },
        order() { return query; },
        range() { return query; },
        maybeSingle() { single = true; return query; },
        then(resolve: (result: any) => unknown) {
          if (update) hooks.beforeUpdate?.();
          const matching = rows.filter(row =>
            listFilters.every(([key, values]) => values.includes(row[key])) &&
            filters.every(([key, value]) => row[key] === value));
          if (update) {
            writes.push({values: structuredClone(update), filters: [...filters]});
            for (const row of matching) Object.assign(row, structuredClone(update), {xmin: String(Number(row.xmin) + 1)});
          }
          const result = fields.includes('misses:details->photoLookupMisses') ? matching.map(row => ({
            id: row.id, version: row.version, venues: row.details.venues, misses: row.details.photoLookupMisses,
          })) : matching;
          return Promise.resolve({data: structuredClone(single ? result[0] ?? null : result), error: null}).then(resolve);
        },
      };
      return query;
    },
  };
  return {db, stored, writes, reservations, hooks};
}

Deno.test('Only exact normalized restaurant names or a delimited branch suffix match', () => {
  for (const [a, b] of [
    [restaurant, restaurant],
    ['The Café & Grill', 'cafe and grill'],
    ["L’Atelier", "L'Atelier"],
    ['D.O.M.', 'DOM'],
    ['The Café & Grill - King West', 'Café and Grill'],
    ['Café and Grill', 'CAFE & GRILL (Downtown)'],
  ]) {
    assert(matchesRestaurantName(a, b), a + ' / ' + b);
    assert(matchesRestaurantName(b, a), b + ' / ' + a);
  }
  for (const other of ['Skyview Bistro', 'Skyview', 'Skyview Fusion Cuisine Express', '', ' - King West']) {
    assert.equal(matchesRestaurantName(restaurant, other), false, other);
  }
});

Deno.test('Attendee votes select the leading option, with ties and no votes decided by option order', () => {
  const d = dinner({restaurant: ''}).details;
  const votes = (names: string[][]) => names.map(restaurants => ({restaurants}));
  assert.equal(photoRestaurant(d, votes([['Cedar Table'], ['Cedar Table', restaurant]])), 'Cedar Table');
  assert.equal(photoRestaurant(d, votes([['Cedar Table'], [restaurant]])), restaurant);
  assert.equal(photoRestaurant(d, []), restaurant);
  assert(!photoRestaurant({...d, restaurants: []}, votes([['Deleted option']])));
  assert.equal(photoRestaurant({...d, restaurant}, votes([['Cedar Table']])), restaurant);
});

Deno.test('A missing ID uses one IDs-only search with the plan city, verifies Details once, and appends a valid venue', async () => {
  for (const location of ['', 'Richmond Hill']) {
    const plan = dinner({location, venues: [{name: 'Cedar Table', placeId: 'cedar-id'}]});
    const {db, stored, writes, reservations} = database(plan);
    const mock = places({ids: [placeId, 'ignored'], displayName: restaurant + ' (Downtown)'});
    const result = await resolveDinnerPhoto(db, plan, 'test-key', 0, mock.request, mock.website);
    assert.equal(result.photo?.url, firstPhoto);
    assert.deepEqual(mock.calls.map(({url}) => url.pathname), [
      '/v1/places:searchText', '/v1/places/' + placeId, '/v1/places/' + placeId + '/photos/first/media',
    ]);
    const search = mock.calls[0].init;
    assert.equal(search.method, 'POST');
    assert.equal(new Headers(search.headers).get('X-Goog-FieldMask'), 'places.id');
    const {textQuery} = JSON.parse(String(search.body));
    assert(textQuery.includes(restaurant));
    assert(textQuery.includes(location || 'Toronto'));
    if (location) assert(!textQuery.includes('Toronto'));
    assert.deepEqual(new Headers(mock.calls[1].init.headers).get('X-Goog-FieldMask')?.split(',').sort(),
      ['displayName', 'photos']);
    assert.equal(reservations.filter(r => r.name === 'meal_reserve_places_search').length, 1);
    assert.deepEqual(reservations.filter(r => r.name === 'meal_reserve_invitation_photo').map(r => r.args), [{plan_id: plan.id}]);
    assert.deepEqual(stored.details.venues, [...plan.details.venues, {name: restaurant, placeId}]);
    assert.equal(stored.version, plan.version);
    assert.equal(writes.length, 1);
    assert(writes[0].filters.some(([key, value]) => key === 'id' && value === plan.id));
    assert(writes[0].filters.some(([key, value]) => key === 'version' && value === plan.version));
    assert(!('version' in writes[0].values));
  }
});

Deno.test('A cancelled plan with a saved ID goes directly to Details and media', async () => {
  const plan = dinner({cancelled: true, venues: [{name: restaurant, placeId}]});
  const {db, reservations, writes} = database(plan);
  const mock = places();
  const result = await resolveDinnerPhoto(db, plan, 'test-key', 0, mock.request, mock.website);
  assert.equal(result.photo?.url, firstPhoto);
  assert.deepEqual(mock.calls.map(({url}) => url.pathname), ['/v1/places/' + placeId, '/v1/places/' + placeId + '/photos/first/media']);
  assert.equal(new Headers(mock.calls[0].init.headers).get('X-Goog-FieldMask'), 'photos');
  assert.deepEqual(reservations.map(r => r.name), ['meal_reserve_invitation_photo']);
  assert.equal(writes.length, 0);
});

Deno.test('A bundled guide leader and a plan without options spend no photo or search quota', async () => {
  for (const options of [['Evvai'], []]) {
    const plan = dinner({restaurant: '', restaurants: options, timeZone: 'America/Sao_Paulo'});
    const {db, reservations} = database(plan);
    const mock = places();
    const result = await resolveDinnerPhoto(db, plan, 'test-key', 0, mock.request, mock.website);
    assert.equal(result.photo, null);
    assert.deepEqual(mock.calls, []);
    assert.deepEqual(reservations, []);
  }
});

Deno.test('An undecided plan uses votes from its own members to resolve the leader’s saved place ID', async () => {
  const plan = dinner({restaurant: '', venues: [{name: 'Cedar Table', placeId}]});
  const {db} = database(plan, [
    {meal_id: plan.id, restaurants: ['Cedar Table']},
    {meal_id: crypto.randomUUID(), restaurants: [restaurant]},
  ]);
  const mock = places();
  const result = await resolveDinnerPhoto(db, plan, 'test-key', 0, mock.request, mock.website);
  assert.equal(result.photo?.url, firstPhoto);
  assert.equal(result.photoRestaurant, 'Cedar Table');
  assert.equal(mock.calls[0].url.pathname, '/v1/places/' + placeId);
});

Deno.test('Lazy saves skip an edited version, a removed name, and simultaneous saves at the same version', async () => {
  for (const change of ['version', 'removed', 'same-version save']) {
    const plan = dinner();
    const {db, stored, hooks} = database(plan);
    if (change === 'version') stored.version++;
    if (change === 'removed') stored.details.restaurants = ['Cedar Table'];
    if (change !== 'same-version save') stored.xmin = '416';
    const before = structuredClone(stored);
    if (change === 'same-version save') {
      before.details.venues.push({name: 'Cedar Table', placeId: 'cedar-id'});
      before.xmin = '416';
      hooks.beforeUpdate = () => Object.assign(stored, structuredClone(before));
    }
    await savePlaceId(db, plan, restaurant, placeId);
    assert.deepEqual(stored, before, change);
  }
});

Deno.test('Lazy saves reject null and invalid Place IDs before writing', async () => {
  const plan = dinner();
  const {db, writes} = database(plan);
  for (const invalid of [null, undefined, '', '../bad', 'x'.repeat(256)]) {
    await savePlaceId(db, plan, restaurant, invalid);
  }
  assert.deepEqual(writes, []);
});

Deno.test('Background lookup resolves missing options, skips saved IDs and never downloads media', async () => {
  const plan = dinner({restaurant: '', venues: [{name: 'Cedar Table', placeId: 'cedar-id'}]});
  const {db, stored, reservations} = database(plan);
  const mock = places();
  await warmDinnerPlaceIds(db, plan.id, 'test-key', mock.request);
  await warmDinnerPlaceIds(db, plan.id, 'test-key', mock.request);
  assert.deepEqual(mock.calls.map(({url}) => url.pathname), ['/v1/places:searchText', '/v1/places/' + placeId]);
  assert.deepEqual(reservations.map(r => r.name), ['meal_reserve_places_search']);
  assert.deepEqual(stored.details.venues, [{name: 'Cedar Table', placeId: 'cedar-id'}, {name: restaurant, placeId}]);
});

Deno.test('An absent ID or a strict name mismatch never creates a venue or repeats the lookup that day', async () => {
  for (const options of [{ids: []}, {ids: [null]}, {ids: [placeId, 'ignored'], displayName: 'Skyview Bistro'}]) {
    const plan = dinner();
    const {db, stored, reservations} = database(plan);
    const mock = places(options);
    const resolve = () => resolveDinnerPhoto(db, structuredClone(stored), 'test-key', 0, mock.request, mock.website);
    assert.equal((await resolve()).photo, null);
    assert.equal((await resolve()).photo, null);
    assert.equal(mock.calls.filter(({url}) => url.pathname.endsWith(':searchText')).length, 1);
    assert.equal(mock.calls.filter(({url}) => url.pathname.endsWith('/' + placeId)).length, options.displayName ? 1 : 0);
    assert.equal(mock.calls.filter(({url}) => url.pathname.endsWith('/media')).length, 0);
    assert.deepEqual(mock.websiteCalls, []);
    assert.deepEqual(stored.details.venues, []);
    assert.deepEqual(reservations.map(r => r.name), ['meal_reserve_places_search']);
  }
});

Deno.test('A no-match from a previous UTC day permits a fresh lookup', async () => {
  const plan = dinner({photoLookupMisses: {day: '2000-01-01', names: [restaurant]}});
  const {db, stored} = database(plan);
  const mock = places();
  const result = await resolveDinnerPhoto(db, plan, 'test-key', 0, mock.request, mock.website);
  assert.equal(result.photo?.url, firstPhoto);
  assert.equal(mock.calls[0].url.pathname, '/v1/places:searchText');
  assert.deepEqual(stored.details.venues, [{name: restaurant, placeId}]);
});

Deno.test('A worker remembers a miss if its save races an edit, scoped to that plan and restaurant', async () => {
  const plan = dinner();
  const {db, stored, hooks} = database(plan);
  hooks.beforeUpdate = () => { stored.xmin = '416'; };
  const mock = places({ids: []});
  const resolve = (row: ReturnType<typeof dinner>) => resolveDinnerPhoto(db, row, 'test-key', 0, mock.request, mock.website);
  assert.equal((await resolve(plan)).photo, null);
  assert(!('photoLookupMisses' in stored.details), 'The edit won the compare-and-set');
  assert.equal((await resolve(stored)).photo, null);
  assert.equal(mock.calls.length, 1, 'This worker already tried that plan and restaurant today');
  const renamed = dinner({restaurant: 'Cedar Table'});
  assert.equal((await resolve({...renamed, id: plan.id})).photo, null);
  assert.equal((await resolve(dinner())).photo, null);
  assert.equal(mock.calls.length, 3, 'A different name or plan still gets its own lookup');
});

Deno.test('Plan-photo and search reservations each fail closed when denied', async () => {
  for (const denied of ['meal_reserve_invitation_photo', 'meal_reserve_places_search']) {
    const plan = dinner(denied === 'meal_reserve_invitation_photo' ? {venues: [{name: restaurant, placeId}]} : {});
    const {db} = database(plan, [], denied);
    const mock = places();
    const result = await resolveDinnerPhoto(db, plan, 'test-key', 0, mock.request, mock.website);
    assert.equal(result.photo, null);
    assert.equal(mock.calls.length, 0);
    assert.deepEqual(mock.websiteCalls, []);
  }
});

Deno.test('Attempts use successive suitable Places photos then the official website', async () => {
  const plan = dinner({venues: [{name: restaurant, placeId}]});
  const {db} = database(plan);
  const mock = places();
  const urls = [];
  for (const attempt of [0, 1, 2]) {
    const result = await resolveDinnerPhoto(db, plan, 'test-key', attempt, mock.request, mock.website);
    urls.push(result.photo?.url);
  }
  assert.deepEqual(urls, [firstPhoto, secondPhoto, exampleWebsite + 'food.jpg']);
  assert.deepEqual(mock.websiteCalls, [exampleWebsite]);
  assert.deepEqual(mock.calls.filter(({url}) => !url.pathname.endsWith('/media')).map(({init}) =>
    new Headers(init.headers).get('X-Goog-FieldMask')), ['photos', 'photos', 'photos', 'websiteUri']);
  assert.deepEqual(mock.calls.filter(({url}) => url.pathname.endsWith('/media')).map(({url}) => url.pathname),
    ['/v1/places/' + placeId + '/photos/first/media', '/v1/places/' + placeId + '/photos/second/media']);
});

Deno.test('A failed media call advances to the next suitable photo and reports its attempt', async () => {
  const plan = dinner({venues: [{name: restaurant, placeId}]});
  const {db} = database(plan);
  const mock = places({brokenPhoto: 'first'});
  const result = await resolveDinnerPhoto(db, plan, 'test-key', 0, mock.request, mock.website);
  assert.equal(result.photo?.url, secondPhoto);
  assert('attempt' in result);
  assert.equal(result.attempt, 1);
  assert.deepEqual(mock.websiteCalls, []);
});

Deno.test('With no usable Google photos, the separate website-only request supplies the first attempt', async () => {
  const plan = dinner({venues: [{name: restaurant, placeId}]});
  const {db} = database(plan);
  const mock = places({noPhotos: true});
  const result = await resolveDinnerPhoto(db, plan, 'test-key', 0, mock.request, mock.website);
  assert.equal(result.photo?.kind, 'website');
  assert.deepEqual(mock.calls.map(({init}) => new Headers(init.headers).get('X-Goog-FieldMask')), ['photos', 'websiteUri']);
  assert.equal((await resolveDinnerPhoto(db, plan, 'test-key', 1, mock.request, mock.website)).photo, null);
  assert.deepEqual(mock.websiteCalls, [exampleWebsite]);
});

Deno.test('A good third Google candidate avoids website Details; three failed media calls allow the site in the final slot', async () => {
  for (const brokenPhoto of ['first-two', 'all']) {
    const plan = dinner({venues: [{name: restaurant, placeId}]});
    const {db, reservations} = database(plan);
    const mock = places({thirdPhoto: true, brokenPhoto});
    const result = await resolveDinnerPhoto(db, plan, 'test-key', 0, mock.request, mock.website);
    assert.equal(result.photo?.url, brokenPhoto === 'all' ? exampleWebsite + 'food.jpg' : 'https://lh3.googleusercontent.com/third');
    assert.equal('attempt' in result && result.attempt, 2);
    assert.deepEqual(mock.calls.map(({url, init}) => new Headers(init.headers).get('X-Goog-FieldMask') || url.pathname.split('/').at(-2)),
      ['photos', 'first', 'second', 'third', ...(brokenPhoto === 'all' ? ['websiteUri'] : [])]);
    assert.deepEqual(reservations.map(r => r.name), Array(3).fill('meal_reserve_invitation_photo'));
  }
});

function listMeal(plan: ReturnType<typeof dinner>) {
  const {restaurant, restaurants, venues, location, timeZone} = plan.details;
  return {id: plan.id, version: plan.version, restaurant, restaurants, venues, location, timeZone,
    organizer: false, restaurantTallies: [], responses: []};
}

Deno.test('List warms at most two authorized missing IDs, uses guest votes for the leader and keeps ballots and misses private', async () => {
  const missed = dinner({photoLookupMisses: {day: new Date().toISOString().slice(0, 10), names: [restaurant]}});
  const guide = dinner({restaurant: 'Evvai', restaurants: ['Evvai'], timeZone: 'America/Sao_Paulo'});
  const known = dinner({venues: [{name: restaurant, placeId}]});
  const leader = dinner({restaurant: ''}), decided = dinner({location: 'Vaughan'}), extra = dinner({location: 'Hamilton'});
  const visible = [missed, guide, known, leader, decided, extra].map(listMeal);
  const {db, reservations, writes} = database(missed, [
    {meal_id: leader.id, restaurants: ['Cedar Table']}, {meal_id: crypto.randomUUID(), restaurants: [restaurant]},
  ], '', [guide, known, leader, decided, extra, dinner({location: 'PRIVATE_OTHER_GROUP'})]);
  const mock = places({ids: []});
  const jobs: Promise<void>[] = [];
  await prepareDinnerList(db, visible, 'test-key', job => jobs.push(job), mock.request);
  await Promise.all(jobs);
  assert.deepEqual(mock.calls.map(({init}) => JSON.parse(String(init.body)).textQuery),
    ['Cedar Table Toronto', restaurant + ' Vaughan']);
  assert.deepEqual(reservations.map(r => r.name), ['meal_reserve_places_search', 'meal_reserve_places_search']);
  assert.deepEqual(writes.map(w => w.filters.find(([key]) => key === 'id')?.[1]), [leader.id, leader.id, decided.id, decided.id]);
  assert.deepEqual(visible, [missed, guide, known, leader, decided, extra].map((p, index) => ({
    ...listMeal(p), photoRestaurant: index === 3 ? 'Cedar Table' : p.details.restaurant,
  })));
});

Deno.test('Simultaneous list workers claim one search even when the provider fails before a venue or confirmed miss can be saved', async () => {
  const plan = dinner(), {db, stored, reservations} = database(plan);
  let requests = 0;
  const unavailable = (async () => { requests++; throw Error('Provider timeout'); }) as typeof fetch;
  const jobs: Promise<void>[] = [];
  await Promise.all([prepareDinnerList, otherWorker.prepareDinnerList].map(prepare =>
    prepare(db, [listMeal(plan)], 'test-key', (job: Promise<void>) => jobs.push(job), unavailable)));
  await Promise.all(jobs);
  assert.equal(requests, 1);
  assert.deepEqual(reservations.map(r => r.name), ['meal_reserve_places_search']);
  assert.equal(stored.version, plan.version);
  assert.deepEqual((stored.details as any).photoLookupMisses, {day: new Date().toISOString().slice(0, 10), names: [], background: [restaurant]});
  const mock = places();
  assert.equal((await resolveDinnerPhoto(db, stored, 'test-key', 0, mock.request, mock.website)).photo?.url, firstPhoto,
    'An interrupted background attempt is not a confirmed miss for a visible photo');
  assert.equal((await otherWorker.resolveDinnerPhoto(db, stored, 'test-key', 0, mock.request, mock.website)).photo?.url, firstPhoto);
  assert.equal(mock.calls.filter(({url}) => url.pathname.endsWith(':searchText')).length, 1);
});

Deno.test('An overlapping visible photo shares the local background lookup, then reserves only its own media attempt', async () => {
  const plan = dinner(), {db, stored, reservations} = database(plan);
  const mock = places(), jobs: Promise<void>[] = [];
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  const request = (async (input, init) => {
    if (String(input).endsWith(':searchText')) { started(); await pending; }
    return mock.request(input, init);
  }) as typeof fetch;
  await prepareDinnerList(db, [listMeal(plan)], 'test-key', job => jobs.push(job), request);
  await entered;
  const view = resolveDinnerPhoto(db, structuredClone(stored), 'test-key', 0, request, mock.website);
  release();
  assert.equal((await view).photo?.url, firstPhoto);
  await Promise.all(jobs);
  assert.deepEqual(reservations.map(r => r.name), ['meal_reserve_places_search', 'meal_reserve_invitation_photo']);
  assert.deepEqual(mock.calls.map(({url}) => url.pathname), [
    '/v1/places:searchText', '/v1/places/' + placeId, '/v1/places/' + placeId + '/photos/first/media',
  ]);
});

Deno.test('An unresolved lookup, failing provider and unavailable background runtime never hold or fail the list', async () => {
  const plan = dinner(), meals = [listMeal(plan)];
  const {db, reservations} = database(plan);
  let release!: () => void, started!: () => void, returned = false, earlyCandidateReads = 0;
  Object.defineProperty(meals[0], 'venues', {enumerable: true, get() {
    if (!returned) earlyCandidateReads++;
    return [];
  }});
  const pending = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const failing = (async () => { started(); await pending; throw Error('Provider timeout'); }) as typeof fetch;
  const jobs: Promise<void>[] = [];
  const list = prepareDinnerList(db, meals, 'test-key', job => jobs.push(job), failing).then(() => { returned = true; });
  await entered;
  await new Promise(resolve => setTimeout(resolve, 0));
  try { assert(returned, 'Member can read the list before the lookup finishes'); } finally { release(); }
  assert.equal(earlyCandidateReads, 0, 'Candidate scans also yield the list response turn');
  await list;
  await Promise.all(jobs);
  await prepareDinnerList(db, meals, 'test-key', job => jobs.push(job), failing);
  await Promise.all(jobs);
  assert.deepEqual(reservations.map(r => r.name), ['meal_reserve_places_search'], 'A transient lookup is not repeated today');
  const unscheduled = dinner(), separate = database(unscheduled);
  await prepareDinnerList(separate.db, [listMeal(unscheduled)], 'test-key', () => { throw Error('No worker'); }, failing);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(separate.reservations, [], 'A rejected background registration does not start a provider request');
  assert.deepEqual(meals, [{...listMeal(plan), photoRestaurant: restaurant}]);
});
