'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {baseMeal, dinnerHarness, dashboardHarness, first, mobile, planner, section} = require('./helpers/dinner-render.cjs');
const {plannerPage} = require('./helpers/planner-page.cjs');

const meal = baseMeal({organizer:true, selectedTime:first, restaurant:'Cedar', hasPhoto:true, version:1});
const photo = {url:'https://lh3.googleusercontent.com/dining-room', authors:[{name:'Alex'}]};
const settle = () => new Promise(resolve => setImmediate(resolve));

function photos(h) {
  const requests = [];
  Object.assign(h, {
    URL, maps: name => 'https://www.google.com/maps/search/?query=' + encodeURIComponent(name),
    guideVenue: () => null,
    api: (action, payload) => new Promise((resolve, reject) => requests.push({action, payload, resolve, reject})),
  });
  if (!h.requestDinnerPhoto) vm.runInContext(section(mobile, 'function venueImage(', '\nfunction setMealAddress('), h);
  return requests;
}

test('host thread updates in place, overlapping detail renders share the photo, and reopening renders the cached figure immediately', async () => {
  const meal = baseMeal({organizer:true, restaurant:'Cedar', hasPhoto:true, version:1});
  const h = dinnerHarness(meal, false, {credential:'session'});
  const requests = photos(h), slots = [], agentCard = {};
  const mapsUrl = h.venueMaps(meal.restaurant, meal);
  h.show = (_, html) => {
    if (slots.length) slots.at(-1).isConnected = false;
    const image = {addEventListener(type, handler) {this[type] = handler;}, getAttribute: () => photo.url};
    const slot = {
      dataset:{restaurant:meal.restaurant, mapsUrl, detailPhoto:''}, isConnected:true, image,
      innerHTML:html.match(/<div class="live-dinner-photo"[^>]*>([\s\S]*?)<\/div>/)[1],
      querySelector(selector) {return selector === 'img' && this.innerHTML.includes('<img') ? image : null;},
    };
    slots.push(slot);
  };
  h.panel.open = true;
  h.panel.querySelector = sel => sel === '[data-live-dinner-photo]' ? slots.at(-1) : sel === '[data-agent-card]' ? agentCard : null;
  h.mealDetails(meal);
  h.mealDetails(meal);
  assert.deepEqual(requests.map(r => r.action), ['agent-tries', 'dinner-photo']);
  requests[0].resolve({tries:[{createdAt:'Earlier', status:'none'}]});
  await settle();
  assert.match(agentCard.outerHTML, /Earlier/);
  assert.equal(slots.length, 2);
  requests[1].resolve({photo});
  await settle();
  const figure = slots[1].innerHTML;
  assert.match(figure, /<figure><img [^>]+loading="eager" fetchpriority="high"/);
  assert.match(figure, /Google Maps[\s\S]+Photo: Alex/);
  assert.doesNotMatch(slots[0].innerHTML, /<figure>/);
  h.mealDetails(meal);
  assert.equal(slots[2].innerHTML, figure);
  assert.equal(requests.length, 2);
  slots[2].image.error();
  assert.equal(slots[2].innerHTML, '', 'failed detail images reveal the cuisine tile');
  assert.equal(requests[2].payload.attempt, 1);
  requests[2].resolve({photo:null});
  await settle();
  assert.match(h.dinnerPhotoMarkup(meal), /View photos on Google Maps/, 'the invitation landing retains its fallback');
  assert.doesNotMatch(h.dinnerPhotoMarkup(meal), /<figure>/);
});

test('photo TTL, short quota backoff, validation, and venue changes within the same dinner', async () => {
  const h = dinnerHarness(meal, false, {credential:'session'}), requests = photos(h);
  let now = 1000;
  h.Date = {now: () => now};
  async function result(restaurant, body, status) {
    const previous = requests.length, pending = h.requestDinnerPhoto({id:meal.id}, h.venueMaps(restaurant, meal), restaurant);
    assert.equal(requests.length, previous + 1);
    if (status) requests.at(-1).reject(Object.assign(Error('Unavailable'), {status}));
    else requests.at(-1).resolve(body);
    return pending;
  }
  await result('Cedar', {photo});
  now += 899_999;
  assert.match(h.dinnerPhotoMarkup(meal), /<figure>/);
  now++;
  assert.doesNotMatch(h.dinnerPhotoMarkup(meal), /<figure>/);
  for (const status of [429, 502]) {
    await result('Cedar', null, status);
    const count = requests.length;
    now += 59_999;
    assert.equal(await h.requestDinnerPhoto({id:meal.id}, h.venueMaps('Cedar', meal), 'Cedar'), null);
    assert.equal(requests.length, count);
    now++;
  }
  await result('Cedar', {photo:null, photoRestaurant:'Cedar'});
  const before = requests.length;
  now += 59_999;
  assert.equal(await h.requestDinnerPhoto({id:meal.id}, h.venueMaps('Cedar', meal), 'Cedar'), null);
  assert.equal(requests.length, before);
  now++;
  await result('Cedar', null, 503);
  await result('Cedar', {photo:{url:'https://googleusercontent.com.attacker.example/invalid'}});
  await result('Cedar', {photo:{kind:'website', url:'http://example.org/insecure'}});
  await result('Cedar', {photo});
  assert.doesNotMatch(h.dinnerPhotoMarkup({...meal, restaurant:'Elm'}), /<figure>/);
  await result('Elm', {photo});
});

test('lazily saving the same venue reuses the photo, while a change between two known place IDs does not', async () => {
  const h = dinnerHarness(meal), requests = photos(h);
  const pending = h.requestDinnerPhoto({id:meal.id}, h.venueMaps('Cedar', meal), 'Cedar');
  requests[0].resolve({photo});
  await pending;
  const withId = {...meal, venues:[{name:'Cedar', placeId:'saved-id'}]};
  assert.match(h.dinnerPhotoMarkup(withId), /<figure>/);
  assert.doesNotMatch(h.dinnerPhotoMarkup({...meal, venues:[{name:'Cedar', placeId:'different'}]}), /<figure>/);
});

test('sign-out clears photos, and an outstanding response cannot refill the next session', async () => {
  const h = dinnerHarness(meal, false, {credential:'session'}), requests = photos(h);
  const mapsUrl = h.venueMaps('Cedar', meal);
  const first = h.requestDinnerPhoto({id:meal.id}, mapsUrl, 'Cedar');
  requests[0].resolve({photo});
  await first;
  const late = h.requestDinnerPhoto({id:'other'}, mapsUrl, 'Cedar');
  Object.assign(h, {savedSession: () => null, forgetSession() {}, clearAccountPlaceLists() {}, render() {},
    window:{EnkaiNativeApp:{native:true}}, calendarChecks:new Map(), calendarStatusAt:0, calendarAccount:null, state:{meals:[]}, view:'dashboard'});
  vm.runInContext(section(planner, 'async function signOut()', '\nconst rememberSelected'), h);
  await h.signOut();
  h.credential = 'session';
  requests[1].resolve({photo});
  await late;
  for (const id of [meal.id, 'other']) assert.doesNotMatch(h.dinnerPhotoMarkup({...meal,id}), /<figure>/);
});

test('only Next Up requests a photo at idle, then inserts it into the existing card; Save-Data and hidden tabs defer it', async () => {
  const later = {...meal, id:'later', selectedTime:'2026-12-10T23:00:00Z'};
  const h = dashboardHarness([later, meal]), requests = photos(h), callbacks = [], inserted = [];
  h.navigator = {connection:{saveData:false}};
  h.window = {requestIdleCallback: fn => callbacks.push(fn)};
  const card = {dataset:{id:meal.id}, classList:{remove(name) {assert.equal(name, 'no-photo');}},
    insertAdjacentHTML(position, html) {assert.equal(position, 'afterbegin'); inserted.push(html);}};
  h.root.querySelector = selector => {
    return selector === '.next-up.no-photo' && h.root.innerHTML.includes('class="next-up no-photo"') ? card : null;
  };
  h.guideVenue = () => ({image:'guide.jpg'});
  h.render();
  h.guideVenue = () => null;
  h.navigator.connection.saveData = true;
  h.render();
  h.navigator.connection.saveData = false;
  h.document.hidden = true;
  h.render();
  assert.equal(callbacks.length, 0);
  h.document.hidden = false;
  h.render();
  h.render();
  assert.equal(callbacks.length, 1);
  h.document.hidden = true;
  await callbacks.shift()();
  assert.equal(requests.length, 0);
  h.document.hidden = false;
  h.render();
  const updated = {...meal, restaurant:'Elm'};
  h.state.meals = [later, updated];
  h.render();
  const before = h.root.innerHTML;
  const preload = callbacks.shift()();
  assert.deepEqual(requests.map(r => [r.action, r.payload.id]), [['dinner-photo', meal.id]]);
  requests[0].resolve({photo});
  await preload;
  assert.equal(h.root.innerHTML, before, 'the photo swap preserves the dashboard and its focus');
  assert.equal(inserted.length, 1);
  assert.ok(inserted[0].includes(photo.url));
  assert.match(inserted[0], /loading="lazy"/);
  assert.match(inserted[0], /decoding="async"/);
  assert.match(inserted[0], /referrerpolicy="no-referrer"/);
  assert.match(inserted[0], /Google Maps/);
  assert.match(h.dinnerPhotoMarkup(updated), /<figure>/);
  h.render();
  assert.equal(callbacks.length, 0);
  assert.ok(h.root.innerHTML.includes(photo.url), 'ready cache is rendered immediately');
  assert.ok(h.card(updated).includes(photo.url), 'later rows reuse the same cache');
  assert.ok(!h.card({...updated, restaurant:'Other place'}).includes(photo.url));
  assert.ok(!h.card(later).includes('<img'));
  assert.deepEqual(requests.map(r => r.payload.id), [meal.id]);
});

test('an in-flight Next Up photo cannot replace a new venue or another account’s tile', async () => {
  for (const change of ['venue', 'account']) {
    const h = dashboardHarness([meal]), requests = photos(h), callbacks = [];
    h.navigator = {};
    h.window = {requestIdleCallback: fn => callbacks.push(fn)};
    h.root.querySelector = selector => selector === '.next-up.no-photo' ? {
      dataset:{id:meal.id}, insertAdjacentHTML() {assert.fail('stale photo painted');},
    } : null;
    h.render();
    const pending = callbacks.shift()();
    if (change === 'venue') h.state.meals = [{...meal, restaurant:'Elm'}];
    else h.credential = 'another session';
    requests[0].resolve({photo});
    await pending;
    assert.doesNotMatch(h.card(h.state.meals[0], 'next-up'), /googleusercontent|Google Maps/);
  }
});

test('returning to the dashboard attaches a photo cached while hidden without a second dinner-photo call', async () => {
  const h = dashboardHarness([meal]), requests = photos(h), callbacks = [], inserted = [];
  h.navigator = {};
  h.window = {requestIdleCallback: fn => callbacks.push(fn)};
  h.refreshOnReturn = () => {}; // The foreground list refresh can still be throttled.
  let returnToDashboard;
  h.document.addEventListener = (name, fn) => {if (name === 'visibilitychange') returnToDashboard = fn;};
  vm.runInContext(section(planner, "document.addEventListener('visibilitychange'", "window.addEventListener('pageshow'"), h);
  h.root.querySelector = selector => selector === '.next-up.no-photo' ? {
    dataset:{id:meal.id}, insertAdjacentHTML: (_, html) => inserted.push(html), classList:{remove() {}},
  } : null;
  h.render();
  const pending = callbacks.shift()();
  h.document.hidden = true;
  requests[0].resolve({photo});
  await pending;
  assert.deepEqual(inserted, []);
  h.document.hidden = false;
  returnToDashboard();
  await callbacks.shift()();
  assert.equal(inserted.length, 1);
  assert.ok(inserted[0].includes(photo.url));
  assert.deepEqual(requests.map(r => r.action), ['dinner-photo']);
});

test('cached website photos have no Google credit, and guide thumbnails take precedence over the cache', async () => {
  const h = dashboardHarness([meal]), requests = photos(h);
  const url = 'https://restaurant.example/dining-room.jpg';
  const pending = h.requestDinnerPhoto({id:meal.id}, h.venueMaps(meal.restaurant, meal), meal.restaurant);
  requests[0].resolve({photo:{kind:'website', url}});
  await pending;
  const card = h.card(meal, 'next-up');
  assert.ok(card.includes(url));
  assert.doesNotMatch(card, /Google Maps/);
  h.guideVenue = () => ({image:'assets/restaurants/spring-sushi-photo-1.webp'});
  const row = h.card(meal);
  const img = row.match(/<img\b[^>]*>/)?.[0];
  for (const attribute of ['width="56"', 'height="56"', 'loading="lazy"', 'decoding="async"']) {
    assert.ok(img?.includes(attribute), attribute);
  }
  assert.match(img, /src="assets\/restaurants\/spring-sushi-photo-1.webp"/);
  assert.ok(!row.includes(url));
  assert.deepEqual(requests.map(r => r.action), ['dinner-photo']);
});

test('a broken dashboard image reveals its existing cuisine tile and invalidates only its own cached photo', async () => {
  const dinner = {...meal, restaurant:'Little Sushi'};
  const h = dashboardHarness([dinner]), requests = photos(h), handlers = {};
  h.root.addEventListener = (type, fn, capture) => {assert.ok(capture); handlers[type] = fn;};
  vm.runInContext(section(planner, 'function dashboardImageEvent(', "root.addEventListener('submit'"), h);
  const pending = h.requestDinnerPhoto({id:dinner.id}, h.venueMaps(dinner.restaurant, dinner), dinner.restaurant);
  requests[0].resolve({photo});
  await pending;
  const row = h.card(dinner);
  assert.match(row, /dash-row-thumb[^>]*>🍣[\s\S]*?<img[^>]+>/);
  let removed = false;
  const image = {matches: () => true, closest: () => ({dataset:{id:dinner.id}}),
    getAttribute: () => photo.url, remove() {removed = true;}};
  handlers.error({target:image, type:'error'});
  assert.ok(removed);
  for (const variant of ['row', 'next-up']) {
    const tile = h.card(dinner, variant);
    assert.match(tile, /🍣/u);
    assert.doesNotMatch(tile, /<img|Google Maps/);
  }
  assert.equal(requests.length, 1);
});

test('the Next Up image retries at idle using the next candidate and stops at the third one', async () => {
  const h = dashboardHarness([meal]), requests = photos(h), idle = [], inserts = [];
  h.navigator = {};
  h.window = {requestIdleCallback:fn => idle.push(fn)};
  const card = {dataset:{id:meal.id}, classList:{add() {}, remove() {}}, insertAdjacentHTML:(_, markup) => inserts.push(markup)};
  h.root.querySelector = selector => selector === '.next-up.no-photo' ? card : null;
  h.root.addEventListener = () => {};
  vm.runInContext(section(planner, 'function dashboardImageEvent(', "root.addEventListener('submit'"), h);
  h.render();
  for (const attempt of [0,1,2]) {
    const pending = idle.shift()();
    const url = photo.url + attempt;
    assert.equal(requests[attempt].payload.attempt, attempt);
    requests[attempt].resolve({photo:{...photo,url}, attempt});
    await pending;
    assert.ok(inserts[attempt].includes('data-attempt="'+attempt+'"'));
    const image = {dataset:{photoKind:'google', attempt:String(attempt)}, matches:()=>true, closest:()=>card,
      getAttribute:()=>url, remove() {}};
    h.dashboardImageEvent({target:image,type:'error'});
  }
  assert.deepEqual(idle, []);
  h.render();
  assert.deepEqual(idle, [], 'routine dashboard redraws retain the terminal fallback');
  h.view = 'discover';
  h.render();
  h.view = 'dashboard';
  h.render();
  const reopened = idle.shift()();
  assert.equal(requests.at(-1).payload.attempt, 0);
  requests.at(-1).resolve({photo});
  await reopened;
  assert.equal(requests.length, 4);
});

function liveSlot(h, plan, name, detail) {
  const image = {
    addEventListener(type, fn) {this[type] = fn;},
    getAttribute() {return slot.innerHTML.match(/src="([^"]+)"/)?.[1];},
  };
  const slot = {
    innerHTML:'', image, isConnected:true,
    dataset:{mapsUrl:h.venueMaps(name, plan), restaurant:name, ...(detail ? {detailPhoto:''} : {})},
    querySelector(selector) {return selector === 'img' && this.innerHTML.includes('<img') ? image : null;},
  };
  return slot;
}

test('detail and invitation requests support typed, undecided, and cancelled plans and stop after three image failures', async () => {
  for (const dinner of [
    {...meal, venues:[], hasPhoto:false},
    {...meal, restaurant:'', restaurants:['Cedar','Elm','Maple'], photoRestaurant:'Elm'},
    {...meal, cancelled:true},
  ]) {
    for (const preview of [false, true]) {
      const h = dinnerHarness(dinner), requests = photos(h);
      const name = dinner.restaurant || dinner.photoRestaurant;
      const payload = preview ? {invite:'invite-code'} : {id:dinner.id};
      const plan = {...dinner, ...(preview ? {id:undefined, ...payload} : {})};
      assert.match(h.dinnerPhotoMarkup(plan), new RegExp('data-restaurant="' + name + '"'));
      let slot = liveSlot(h, plan, name, !preview);
      const surface = {querySelector:() => slot};
      const pending = h.loadDinnerPhoto(surface, payload);
      for (const attempt of [0,1,2]) {
        assert.deepEqual({...requests[attempt].payload}, {...payload, attempt});
        assert.equal(requests[attempt].action, preview ? 'preview-photo' : 'dinner-photo');
        const url = photo.url + attempt;
        requests[attempt].resolve({photo:{...photo, url}, attempt, photoRestaurant:name});
        await settle();
        assert.ok(slot.innerHTML.includes(url));
        slot.image.error();
      }
      await pending;
      assert.equal(requests.length, 3);
      assert.doesNotMatch(slot.innerHTML, /<img/);
      assert.equal(slot.innerHTML.includes('View photos on Google Maps'), preview);
      slot = liveSlot(h, plan, name, !preview);
      await h.loadDinnerPhoto(surface, payload);
      assert.equal(requests.length, 3, 'redrawing the same open view retains its terminal fallback');
      const reopened = h.loadDinnerPhoto({querySelector:() => liveSlot(h, plan, name, !preview)}, payload);
      assert.equal(requests.at(-1).payload.attempt, 0, 'a fresh view can retry the first candidate');
      requests.at(-1).resolve({photo});
      await reopened;
    }
  }
});

test('image retry continues past a server-skipped candidate and a website error ends the chain', async () => {
  const h = dinnerHarness(meal), requests = photos(h);
  const slot = liveSlot(h, meal, meal.restaurant, true);
  const pending = h.loadDinnerPhoto({querySelector:() => slot}, {id:meal.id});
  requests[0].resolve({photo, attempt:1});
  await pending;
  slot.image.error();
  assert.equal(requests[1].payload.attempt, 2);
  requests[1].resolve({photo:{kind:'website', url:'https://restaurant.example/photo.jpg'}, attempt:2});
  await settle();
  slot.image.error();
  assert.equal(requests.length, 2);
  assert.equal(slot.innerHTML, '');
});

test('a changed leader cannot populate the previous restaurant’s cached photo', async () => {
  const h = dinnerHarness(meal), requests = photos(h);
  const dinner = {...meal, restaurant:'', restaurants:['Cedar','Elm'], photoRestaurant:'Cedar'};
  const pending = h.requestDinnerPhoto({id:dinner.id}, h.venueMaps('Cedar', dinner), 'Cedar');
  requests[0].resolve({photo, photoRestaurant:'Elm'});
  assert.equal(await pending, undefined);
  assert.doesNotMatch(h.dinnerPhotoMarkup(dinner), /<figure>/);
  assert.doesNotMatch(h.dinnerPhotoMarkup({...dinner, photoRestaurant:'Elm'}), /<figure>/);
});

test('closing a detail and leaving an invitation release their per-open retry state', async () => {
  const page = await plannerPage();
  page.window.stopRestaurantPhotos = () => {};
  page.panel.classList = {remove() {}};
  page.panel.open = true;
  page.panel.heroPhotoView = {exhausted:true};
  page.panel.close();
  page.panel.emit('close', {});
  assert.equal(page.panel.heroPhotoView, null);
  page.root.heroPhotoView = {exhausted:true};
  page.run("invite=null; view='dashboard'; render()");
  assert.equal(page.root.heroPhotoView, null);
});

test('a guide leader uses the bundled image on detail, dashboard and a preview with a blank location', () => {
  const h = dashboardHarness([meal]), requests = photos(h);
  const guide = {id:'local-guide', name:'Elm', location:'Toronto', image:'assets/guide.webp', source:'#'};
  h.window = {ENKAI_VENUES:[guide]};
  h.guideVenue = (name, location) => name === guide.name && location === guide.location ? guide : null;
  const poll = {...meal, restaurant:'', restaurants:['Cedar','Elm'], photoRestaurant:'Elm', location:''};
  assert.ok(!h.hasLiveDinnerPhoto(poll));
  assert.match(h.dinnerPhotoMarkup(poll), /assets\/guide.webp/);
  assert.match(h.card(poll, 'next-up'), /assets\/guide.webp/);
  const preview = {photoRestaurant:'Elm', location:'', photoGuideId:guide.id};
  assert.match(h.dinnerPhotoMarkup(preview), /assets\/guide.webp/);
  assert.equal(h.dinnerPhotoMarkup({restaurant:'', restaurants:[]}), '');
  assert.deepEqual(requests, []);
});

test('an area edit keeps the guide image, and a changed selection or poll leader refetches the open hero', async () => {
  const h = dinnerHarness(meal), requests = photos(h);
  const guide = {image:'images/cedar.webp', source:'https://example.test'};
  h.guideVenue = name => name === 'Cedar' ? guide : null;
  const image = {getAttribute:()=>guide.image};
  const hero = {outerHTML:'original photo node', querySelector:selector=>selector==='img'?image:null};
  const response = {querySelector:()=>null};
  const slots={'.dinner-detail-photo':hero,'[data-dinner-response]':response,'[data-detail-action]':{}};
  h.panel.querySelector=selector=>selector==='.dinner-detail'?{querySelector:s=>slots[s],classList:{toggle(){}}}:slots[selector];
  h.document={activeElement:null};
  h.syncPinnedActionLayout=()=>{};
  h.repaintDinnerDetail(meal,{...meal,location:'Toronto west'});
  assert.equal(hero.outerHTML,'original photo node');
  assert.deepEqual(requests, []);
  slots['[data-live-dinner-photo]'] = liveSlot(h, meal, 'Elm', true);
  h.repaintDinnerDetail(meal,{...meal,restaurant:'Elm'});
  assert.match(hero.outerHTML,/data-live-dinner-photo data-restaurant="Elm"/);
  requests[0].resolve({photo});
  await settle();
  assert.ok(slots['[data-live-dinner-photo]'].innerHTML.includes(photo.url));

  const poll = {...meal, restaurant:'', restaurants:['Elm','Oak'], photoRestaurant:'Elm'};
  slots['[data-live-dinner-photo]'] = liveSlot(h, poll, 'Oak', true);
  h.repaintDinnerDetail(poll,{...poll,photoRestaurant:'Oak'});
  assert.match(hero.outerHTML,/data-live-dinner-photo data-restaurant="Oak"/);
  assert.ok(!hero.outerHTML.includes(photo.url));
  requests[1].resolve({photo:{...photo,url:photo.url+'-oak'}});
  await settle();
  assert.ok(slots['[data-live-dinner-photo]'].innerHTML.includes(photo.url+'-oak'));

  const branch = id => ({...poll, photoRestaurant:'Oak', venues:[{name:'Oak', placeId:id}]});
  const changed = branch('oak-south');
  slots['[data-response-body]'] = {};
  slots['[data-live-dinner-photo]'] = liveSlot(h, changed, 'Oak', true);
  h.repaintDinnerDetail(branch('oak-north'), changed);
  assert.equal(requests.length, 3);
  requests[2].resolve({photo:{...photo,url:photo.url+'-south'}});
  await settle();
  assert.ok(slots['[data-live-dinner-photo]'].innerHTML.includes(photo.url+'-south'));
});
