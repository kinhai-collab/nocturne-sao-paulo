'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {baseMeal, dinnerHarness, dashboardHarness, first, mobile, planner, section} = require('./helpers/dinner-render.cjs');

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
  vm.runInContext(section(mobile, 'function venueImage(', '\nfunction setMealAddress('), h);
  return requests;
}

test('host thread updates in place, overlapping detail renders share the photo, and reopening renders the cached figure immediately', async () => {
  const h = dinnerHarness(meal, false, {credential:'session'});
  const requests = photos(h), slots = [], agentCard = {};
  const mapsUrl = h.venueMaps(meal.restaurant, meal);
  h.show = (_, html) => {
    if (slots.length) slots.at(-1).isConnected = false;
    const image = {addEventListener(type, handler) {this[type] = handler;}, getAttribute: () => photo.url};
    const slot = {
      dataset:{restaurant:meal.restaurant, mapsUrl}, isConnected:true, image,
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
  assert.match(slots[2].innerHTML, /View photos on Google Maps/);
  assert.doesNotMatch(h.dinnerPhotoMarkup(meal), /<figure>/);
});

test('photo TTL, short quota backoff, validation, and venue changes within the same dinner', async () => {
  const h = dinnerHarness(meal, false, {credential:'session'}), requests = photos(h);
  let now = 1000;
  h.Date = {now: () => now};
  async function result(restaurant, body, status) {
    const previous = requests.length, pending = h.requestDinnerPhoto(meal.id, h.venueMaps(restaurant, meal));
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
    assert.equal(await h.requestDinnerPhoto(meal.id, h.venueMaps('Cedar', meal)), null);
    assert.equal(requests.length, count);
    now++;
  }
  await result('Cedar', null, 503);
  await result('Cedar', {photo:{url:'https://googleusercontent.com.attacker.example/invalid'}});
  await result('Cedar', {photo:{kind:'website', url:'http://example.org/insecure'}});
  await result('Cedar', {photo});
  assert.doesNotMatch(h.dinnerPhotoMarkup({...meal, restaurant:'Elm'}), /<figure>/);
  await result('Elm', {photo});
});

test('sign-out clears photos, and an outstanding response cannot refill the next session', async () => {
  const h = dinnerHarness(meal, false, {credential:'session'}), requests = photos(h);
  const mapsUrl = h.venueMaps('Cedar', meal);
  const first = h.requestDinnerPhoto(meal.id, mapsUrl);
  requests[0].resolve({photo});
  await first;
  const late = h.requestDinnerPhoto('other', mapsUrl);
  Object.assign(h, {savedSession: () => null, forgetSession() {}, clearAccountPlaceLists() {}, render() {},
    window:{EnkaiNativeApp:{native:true}}, calendarChecks:new Map(), calendarStatusAt:0, calendarAccount:null, state:{meals:[]}, view:'dashboard'});
  vm.runInContext(section(planner, 'async function signOut()', '\nconst rememberSelected'), h);
  await h.signOut();
  h.credential = 'session';
  requests[1].resolve({photo});
  await late;
  for (const id of [meal.id, 'other']) assert.doesNotMatch(h.dinnerPhotoMarkup({...meal,id}), /<figure>/);
});

test('dashboard prefetch runs once at idle for the live Next Up photo and respects Save-Data and hidden tabs', async () => {
  const later = {...meal, id:'later', selectedTime:'2026-12-10T23:00:00Z'};
  const h = dashboardHarness([later, meal]), requests = photos(h), callbacks = [], images = [];
  h.navigator = {connection:{saveData:false}};
  h.window = {requestIdleCallback: fn => callbacks.push(fn)};
  h.Image = class { constructor() {images.push(this);} };
  h.root.querySelector = selector => {
    const id = selector === '.next-up.no-photo' && h.root.innerHTML.match(/data-id="([^"]+)" aria-label="[^"]*" class="next-up no-photo"/)?.[1];
    return id ? {dataset:{id}} : null;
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
  const preload = callbacks.shift()();
  assert.deepEqual(requests.map(r => [r.action, r.payload.id]), [['dinner-photo', meal.id]]);
  requests[0].resolve({photo});
  await preload;
  assert.equal(images.length, 1);
  assert.deepEqual([images[0].src, images[0].referrerPolicy, images[0].decoding], [photo.url, 'no-referrer', 'async']);
  assert.match(h.dinnerPhotoMarkup(updated), /<figure>/);
  h.render();
  assert.equal(callbacks.length, 0);
});
