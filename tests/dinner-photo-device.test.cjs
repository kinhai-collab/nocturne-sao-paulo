'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {plannerPage, storage} = require('./helpers/planner-page.cjs');
const {baseMeal} = require('./helpers/dinner-render.cjs');

const token = 'sample-session';
const owner = createHash('sha256').update(token).digest('hex').slice(0, 32);
const photoKey = 'enkai-dinner-photos-v1:' + owner;
const dashboardKey = 'enkai-dashboard-v1:' + owner;
const day = 24 * 60 * 60 * 1000;
const meal = baseMeal({restaurant:'Copper Table', restaurants:['Copper Table', 'Elm Room'],
  selectedTime:'2099-01-11T20:00:00Z', venues:[{name:'Copper Table', placeId:'copper-id'}]});
const authors = [{name:'Google Maps contributor', uri:'https://www.google.com/maps/contrib/1'}];
const photo = {kind:'google', url:'https://lh3.googleusercontent.com/sample', authors,
  source:'https://www.google.com/maps/place/sample'};

function savedDevice() {
  const localStorage = storage();
  localStorage.setItem('nocturne-planner-session', JSON.stringify({token, provider:'google', persistent:true}));
  return localStorage;
}

async function launch(localStorage, plan = meal, photoReply = ({attempt}) => ({photo, attempt})) {
  const page = await plannerPage(({action, ...payload}) => {
    if (action === 'list') return Response.json([plan]);
    if (action === 'dinner-photo') return Response.json(photoReply(payload));
    if (action === 'lists-get') return Response.json({account:'sample', lists:[]});
    if (action === 'invitations-list') return Response.json([]);
    if (action === 'auth-check') return Response.json({error:'Expired session'}, {status:401});
    return Response.json({ok:true});
  }, {localStorage});
  page.window.plan = plan;
  const request = () => page.run('requestDinnerPhoto({id:plan.id}, venueMaps(photoRestaurant(plan), plan), photoRestaurant(plan))');
  const attempts = () => page.requests.filter(request => request.body.action === 'dinner-photo').map(request => request.body.attempt);
  return {page, request, attempts};
}

test('a second page load uses the account’s device entry, preserving the winning attempt and attribution outside the dashboard snapshot', async () => {
  const device = savedDevice();
  const first = await launch(device, meal, () => ({photo, attempt:1}));
  await first.request();
  await first.page.run('EnkaiDashboardCache.save([plan], credential)');
  assert.deepEqual(first.attempts(), [0]);
  const [entry] = JSON.parse(device.getItem(photoKey));
  assert.deepEqual(Object.keys(entry).sort(), ['planId','restaurant','placeId','photo','attempt','at'].sort());
  assert.deepEqual(entry.photo, photo);
  assert.equal(entry.planId, meal.id);
  assert.equal(entry.restaurant, meal.restaurant);
  assert.equal(entry.placeId, 'copper-id');
  assert.equal(entry.attempt, 1);
  const snapshot = device.getItem(dashboardKey);
  assert.ok(JSON.parse(snapshot).meals.length);
  assert.doesNotMatch(snapshot, /https:/i);

  const second = await launch(device);
  assert.equal((await second.request()).url, photo.url);
  assert.deepEqual(second.attempts(), []);
  assert.match(second.page.run('dinnerPhotoMarkup(plan)'), /Google Maps contributor/);
  assert.equal(JSON.parse(device.getItem(photoKey))[0].at, entry.at);
});

test('the three-day TTL is measured from resolution, including when a device hit was recently used', async () => {
  const device = savedDevice(), first = await launch(device);
  await first.request();
  const [{at}] = JSON.parse(device.getItem(photoKey));
  const second = await launch(device);
  second.page.window.now = at + 3 * day - 1;
  second.page.run('Date = class extends Date { static now() { return now; } }');
  assert.equal((await second.request()).url, photo.url);
  assert.deepEqual(second.attempts(), []);
  second.page.window.now++;
  await second.request();
  assert.deepEqual(second.attempts(), [0], 'a hit just before expiry must not renew the URL');
});

test('changes to a restaurant, poll leader, or place ID invalidate the previous device photo', async () => {
  const poll = {...meal, restaurant:'', photoRestaurant:meal.restaurant};
  const withoutId = {...meal, venues:[]};
  for (const [before, after] of [
    [withoutId, {...withoutId, restaurant:'Elm Room'}],
    [{...poll, venues:[]}, {...poll, venues:[], photoRestaurant:'Elm Room'}],
    [meal, {...meal, venues:[{name:meal.restaurant, placeId:'another-branch'}]}],
    [withoutId, meal], [meal, withoutId],
  ]) {
    const device = savedDevice(), first = await launch(device, before);
    await first.request();
    const second = await launch(device, before);
    // Promote the disk hit into the new session before the plan changes.
    await second.request();
    assert.deepEqual(second.attempts(), []);
    second.page.window.plan = after;
    assert.ok(!second.page.run('card(plan)').includes(photo.url));
    await second.request();
    assert.deepEqual(second.attempts(), [0]);
  }
});

for (const readOnly of [false, true]) test('a broken persisted image refetches its own attempt once with ' +
  (readOnly ? 'read-only' : 'writable') + ' storage', async () => {
  const device = savedDevice(), first = await launch(device, meal, () => ({photo, attempt:1}));
  await first.request();
  const second = await launch(device);
  const {page} = second;
  const mapsUrl = page.run('venueMaps(plan.restaurant, plan)');
  const image = {getAttribute:() => photo.url, addEventListener(type, fn) { this[type] = fn; }};
  const slot = {isConnected:true, dataset:{mapsUrl, restaurant:meal.restaurant, detailPhoto:''},
    innerHTML:'', querySelector(s) { return s === 'img' && this.innerHTML.includes('<img') ? image : null; }};
  page.window.surface = {open:true, querySelector:() => slot};
  await page.run('loadDinnerPhoto(surface, {id:plan.id})');
  assert.deepEqual(second.attempts(), []);
  assert.ok(slot.innerHTML.includes(photo.url));
  // Recovery must still reach the server if the browser refuses to evict the broken disk entry.
  if (readOnly) device.setItem = () => { throw Error('Storage unavailable'); };
  await image.error();
  await new Promise(setImmediate);
  assert.deepEqual(second.attempts(), [1]);
  await image.error();
  await new Promise(setImmediate);
  assert.deepEqual(second.attempts(), [1, 2], 'a failed fresh response advances even when its URL is unchanged');
  await image.error();
  await new Promise(setImmediate);
  assert.equal(slot.innerHTML, '');
  assert.deepEqual(second.attempts(), [1, 2]);
  if (!readOnly) assert.deepEqual(JSON.parse(device.getItem(photoKey)), []);
});

test('only the 60 newest successful plan photos survive across page loads', async () => {
  const device = savedDevice(), {page, request} = await launch(device);
  page.window.now = Date.now();
  page.run('Date = class extends Date { static now() { return now; } }');
  for (let index = 0; index < 62; index++) {
    page.window.now++;
    page.window.plan = {...meal, id:'plan-' + index};
    await request();
  }
  const entries = JSON.parse(device.getItem(photoKey));
  assert.equal(entries.length, 60);
  assert.deepEqual(new Set(entries.map(row => row.planId)), new Set(Array.from({length:60}, (_, i) => 'plan-' + (i + 2))));
  const second = await launch(device, {...meal, id:'plan-2'});
  await second.request();
  assert.deepEqual(second.attempts(), []);
  second.page.window.plan = {...meal, id:'plan-0'};
  await second.request();
  assert.deepEqual(second.attempts(), [0]);
});

test('sign-out, 401, account switch, and account deletion remove device photos', async () => {
  for (const action of ['signout','401','switch','delete']) {
    const device = savedDevice(), {page, request} = await launch(device);
    await request();
    assert.ok(device.getItem(photoKey), action);
    if (action === '401') await assert.rejects(page.run("api('auth-check')"));
    else if (action === 'signout') await page.run('signOut()');
    else if (action === 'switch') {
      page.run("storeSession('another-account', true)");
      await page.run('EnkaiDashboardCache.selectSession(credential, true, savedSession)');
    } else {
      page.open(); page.type('DELETE'); page.submit();
      await new Promise(setImmediate);
      assert.equal(page.run('credential'), '');
    }
    assert.equal(device.getItem(photoKey), null, action);
  }
});
