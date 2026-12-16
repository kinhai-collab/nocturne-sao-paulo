'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {dashboardHarness, baseMeal, planner, section} = require('./helpers/dinner-render.cjs');

const dates = Array.from({length:7}, (_, i) => ({
  ...baseMeal({organizer:true, restaurant:'Venue ' + i, restaurants:['Venue ' + i]}),
  id:'meal-' + i, selectedTime:`2026-12-${10 + i}T20:00:00Z`,
}));
const imageUrl = id => 'https://lh3.googleusercontent.com/' + id;
const tick = () => new Promise(setImmediate);

// The observer and network are driven independently so a test can leave three
// requests pending while another row scrolls into, or out of, view.
function dashboard(meals = dates, options = {}) {
  const h = dashboardHarness(meals, options);
  const observers = [], requests = [];
  class Observer {
    constructor(notify, config) {
      this.notify = notify;
      this.config = config;
      this.targets = new Set();
      observers.push(this);
    }
    observe(node) { this.targets.add(node); }
    unobserve(node) { this.targets.delete(node); }
    disconnect() { this.targets.clear(); this.disconnected = true; }
    show(...targets) {
      this.notify(targets.map(target => ({target, isIntersecting:true, intersectionRatio:1})));
    }
  }
  h.window = {IntersectionObserver:Observer};
  h.IntersectionObserver = Observer;
  h.navigator = {connection:{saveData:false}};
  h.api = (action, body) => {
    assert.equal(action, 'dinner-photo');
    const request = Promise.withResolvers();
    requests.push({...request, ...body});
    return request.promise;
  };
  const rendered = meals.map((meal, i) => {
    const next = i === 0 && h.view === 'dashboard';
    const classes = new Set([next ? 'next-up' : 'dash-row', 'no-photo']);
    const card = {
      dataset:{id:meal.id}, isConnected:true, inserts:[], next,
      classList:{contains:name => classes.has(name), add:name => classes.add(name), remove:name => classes.delete(name)},
      matches:selector => selector.includes(next ? '.next-up' : '.dash-row'),
      closest:() => card,
      querySelector:selector => selector === '.dash-row-thumb' ? thumb : null,
      insertAdjacentHTML(position, html) { this.inserts.push(html); },
    };
    const thumb = {isConnected:true, inserts:[], dataset:{}, closest:() => card, matches:s => s === '.dash-row-thumb',
      querySelector:() => null, insertAdjacentHTML(position, html) { this.inserts.push(html); }};
    return {meal, card, thumb, target:next ? card : thumb, next};
  });
  h.root.querySelectorAll = selector => {
    if (!selector.includes('.dash-row') && !selector.includes('.next-up')) return [];
    return rendered.filter(({meal}) => h.hasLiveDinnerPhoto(meal)).map(row => row.target);
  };
  h.root.contains = target => rendered.some(({card, thumb}) => target === card || target === thumb);
  h.root.addEventListener = () => {};
  vm.runInContext(section(planner, 'function dashboardImageEvent(', "root.addEventListener('submit'"), h);
  return {h, rendered, observers, requests};
}

test('one observer schedules Next Up and visible rows, with at most three pending dinner-photo requests across redraws', async () => {
  const {h, rendered, requests, observers} = dashboard();
  h.render();
  assert.equal(observers.length, 1);
  const observer = observers[0];
  assert.deepEqual(observer.targets, new Set(rendered.map(row => row.target)));
  assert.deepEqual(requests, []);
  observer.notify([{target:rendered[1].target, isIntersecting:false, intersectionRatio:0}]);
  assert.deepEqual(requests, []);
  observer.show(...rendered.slice(0, 6).map(row => row.target));
  await tick();
  assert.equal(requests.length, 3);
  h.render();
  assert.ok(observer.disconnected);
  observers.at(-1).show(...rendered.slice(0, 6).map(row => row.target));
  await tick();
  assert.equal(requests.length, 3, 'old in-flight requests still occupy their slots');
  for (let i = 0; i < 6; i++) {
    const request = requests[i];
    assert.ok(request);
    request.resolve({photo:{kind:'google', url:imageUrl(request.id), authors:[]}});
    await tick();
    assert.ok(requests.length <= Math.min(6, 4 + i));
  }
  assert.deepEqual(new Set(requests.map(r => r.id)), new Set(dates.slice(0, 6).map(row => row.id)));
  for (const {meal, target} of rendered.slice(0, 6)) {
    const html = target.inserts.join('');
    assert.ok(html.includes(imageUrl(meal.id)), meal.id);
    assert.match(html, /Google Maps/);
  }
  assert.equal(rendered[6].target.inserts.length, 0);
});

test('a poll row requests its leader on intersection, while the bundled guide row needs no request', async () => {
  const poll = {...dates[0], restaurant:'', restaurants:['Elm','Copper'], photoRestaurant:'Copper'};
  const guide = {...dates[1], restaurant:'', restaurants:['Elm','Local guide'], photoRestaurant:'Local guide'};
  const {h, rendered, requests, observers} = dashboard([poll, guide], {view:'polls',
    guideVenue:name => name === 'Local guide' ? {image:'assets/guide.webp'} : null});
  h.render();
  assert.match(h.root.innerHTML, /assets\/guide.webp/);
  assert.equal(requests.length, 0);
  const wrap = h.requestDinnerPhoto;
  let restaurant;
  h.requestDinnerPhoto = (payload, mapsUrl, name, attempt) => {
    restaurant = name;
    return wrap(payload, mapsUrl, name, attempt);
  };
  observers[0].show(...observers[0].targets);
  await tick();
  assert.equal(restaurant, 'Copper');
  assert.deepEqual(requests.map(r => r.id), [poll.id]);
  requests[0].resolve({photoRestaurant:'Copper', photo:{url:imageUrl(poll.id)}});
  await tick();
  assert.ok(rendered[0].thumb.inserts.join('').includes(imageUrl(poll.id)));
});

test('a guest avatar appearing on Next Up cannot suppress the venue photo', async () => {
  const {h, rendered, requests, observers} = dashboard();
  const {card, meal} = rendered[0];
  card.querySelector = selector => selector === 'img' ? {dataset:{profileImage:''}} : null;
  h.render();
  observers[0].show(card);
  assert.deepEqual(requests.map(request => request.id), [meal.id]);
  requests[0].resolve({photo:{url:imageUrl(meal.id)}});
  await tick();
  assert.ok(card.inserts[0].includes(imageUrl(meal.id)));
});

test('a queued row that scrolls out of view waits until it is visible again', async () => {
  const {h, rendered, requests, observers} = dashboard();
  h.render();
  const [observer] = observers;
  const targets = rendered.slice(0, 4).map(row => row.target);
  observer.show(...targets);
  assert.equal(requests.length, 3);
  observer.notify([{target:targets[3], isIntersecting:false}]);
  for (const request of requests) request.resolve({photo:null});
  await tick();
  assert.equal(requests.length, 3);
  observer.show(targets[3]);
  assert.equal(requests[3].id, rendered[3].meal.id);
  requests[3].resolve({photo:null});
  await tick();
});

test('a failed row advances to the next candidate after the observer resumes', async () => {
  const {h, rendered, requests, observers} = dashboard();
  const {meal, card, thumb} = rendered[1];
  h.render();
  observers[0].show(thumb);
  requests[0].resolve({photo:{url:imageUrl(meal.id)}, attempt:1});
  await tick();
  h.document.hidden = true;
  h.disconnectDashboardPhotos();
  const image = {dataset:{attempt:'1', photoKind:'google'}, matches:() => true, closest:() => card,
    getAttribute:() => imageUrl(meal.id), remove() {}};
  h.dashboardImageEvent({type:'error', target:image});
  assert.equal(requests.length, 1);
  h.document.hidden = false;
  h.observeDashboardPhotos();
  observers[1].show(thumb);
  assert.deepEqual(requests.map(request => request.attempt), [0,2]);
  requests[1].resolve({photo:null});
  await tick();
});

test('stale saved dates, a hidden document, and Save-Data suppress row and Next Up requests', async () => {
  for (const guard of ['saved','hidden','saveData']) {
    const {h, rendered, requests, observers} = dashboard();
    h.pendingMealId = null;
    if (guard === 'saved') h.state.dashboardStale = true;
    if (guard === 'hidden') h.document.hidden = true;
    if (guard === 'saveData') h.navigator.connection.saveData = true;
    h.render();
    for (const observer of observers) observer.show(...rendered.map(row => row.target));
    await tick();
    assert.deepEqual(requests, [], guard);
  }
});

test('a row removes the failed image and credit, advances candidates, and keeps its cuisine tile after three errors', async () => {
  const {h, rendered, requests, observers} = dashboard();
  h.render();
  const {meal, thumb, card} = rendered[1];
  observers[0].show(thumb);
  for (let attempt = 0; attempt < 3; attempt++) {
    await tick();
    const request = requests[attempt];
    assert.equal(request.attempt, attempt);
    const url = imageUrl(meal.id + '-' + attempt);
    request.resolve({photo:{url, kind:'google'}, attempt});
    await tick();
    assert.ok(thumb.inserts.at(-1).includes(url));
    const credit = {matches:() => true, remove() { this.removed = true; }};
    const image = {dataset:{attempt:String(attempt), photoKind:'google'}, nextElementSibling:credit,
      matches:() => true, closest:() => card, getAttribute:() => url, remove() { this.removed = true; }};
    h.dashboardImageEvent({type:'error', target:image});
    assert.ok(image.removed && credit.removed);
  }
  await tick();
  assert.equal(requests.length, 3);
  const row = h.card(meal);
  assert.match(row, /dash-row-thumb[^>]*>\s*[^\s<]/u);
  assert.doesNotMatch(row, /<img|Google Maps/);
});

test('cancelled row photos have the same saturation and brightness as cancelled detail photos', () => {
  const {h} = dashboard();
  const cancelled = h.card({...dates[0], cancelled:true});
  assert.match(cancelled, /<button [^>]*class="dash-row" data-cancelled\b/);
  assert.doesNotMatch(h.card(dates[0]), /data-cancelled/);
  const css = fs.readFileSync('planner.css', 'utf8');
  for (const selector of ['.dash-row[data-cancelled] .dash-row-thumb img', '.dinner-detail.is-cancelled .dinner-detail-photo img']) {
    const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(([, selectors, declarations]) =>
      selectors.includes(selector) && /filter:\s*saturate\(\.5\)\s+brightness\(\.75\)/.test(declarations));
    assert.ok(rule, selector);
  }
});
