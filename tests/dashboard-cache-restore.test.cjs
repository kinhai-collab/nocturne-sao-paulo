const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {plannerPage, storage} = require('./helpers/planner-page.cjs');
const {baseMeal} = require('./helpers/dinner-render.cjs');

const prefix = 'enkai-dashboard-v1:';
const owner = token => createHash('sha256').update(token).digest('hex').slice(0, 32);
const session = {token:'session-A', provider:'google', persistent:true};
const guest = baseMeal({id:'book-club', title:'Book club', version:1, selectedTime:'2099-06-01T22:00:00Z',
  restaurant:'Cedar', status:'Confirmed', organizer:false, hostName:'Joan',
  attendanceResponses:[{name:'Jae', attendance:'going'}], myVote:{attendance:'going'}});
const poll = baseMeal({id:'new-poll', title:'Choose a date', version:1, organizer:true});
const meals = [guest, poll];

const tick = () => new Promise(resolve => setImmediate(resolve));
async function waitFor(read, description) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await tick();
  }
  assert.fail('Timed out waiting for ' + description);
}

function heldRequests() {
  const calls = new Map(), screens = [];
  function reply({action}, html) {
    screens.push(html);
    const request = Promise.withResolvers();
    calls.set(action, request);
    return request.promise;
  }
  async function respond(action, data, status = 200) {
    const request = await waitFor(() => calls.get(action), action);
    request.resolve(Response.json(data, {status}));
  }
  return {calls, screens, reply, respond};
}

async function savedPage() {
  const localStorage = storage(), sessionStorage = storage();
  const cached = await plannerPage();
  const snapshot = cached.run('EnkaiDashboardCache.dashboardCacheSnapshot(' + JSON.stringify(meals) + ')');
  localStorage.setItem('nocturne-planner-session', JSON.stringify(session));
  localStorage.setItem(prefix + owner(session.token), JSON.stringify({v:1, owner:owner(session.token), savedAt:Date.now(), meals:snapshot}));
  return {localStorage, sessionStorage};
}

function leftoverKeys(stores) {
  for (const [index, store] of Object.values(stores).entries()) {
    store.setItem('unrelated', 'keep');
    for (const suffix of ['B','C']) store.setItem(prefix + owner('prior' + index + suffix), 'old account');
  }
}

function assertPurged(stores, retained = []) {
  for (const store of Object.values(stores)) {
    assert.deepEqual([...store.values.keys()].filter(key => key.startsWith(prefix) && !retained.includes(key)), []);
    assert.equal(store.getItem('unrelated'), 'keep');
  }
}

function dinnerButton(meal) {
  return {
    dataset:{id:meal.id}, wait:'', setAttribute(name, value){this[name]=value;}, removeAttribute(name){delete this[name];},
    insertAdjacentHTML(_, markup){this.wait=markup;},
    querySelector(selector) {
      return selector === '[data-meal-updating]' && this.wait ? {remove:()=>{this.wait='';}, closest:()=>this} : null;
    },
  };
}

async function openSaved() {
  const stores = await savedPage();
  leftoverKeys(stores);
  const network = heldRequests();
  const status = {textContent:'Updating…', removed:false, remove(){this.removed=true;}, toggleAttribute(){}};
  const dashboard = {offers:[], insertAdjacentHTML(position, markup) {
    assert.equal(position, 'beforebegin');
    this.offers.push(markup);
  }};
  const cards = meals.map(dinnerButton);
  const page = await plannerPage(network.reply, {...stores, duringBoot:true, prepare({root, window}) {
    window.requestAnimationFrame = () => 1;
    root.contains = () => false;
    root.querySelector = selector => {
      if (selector === '[data-dashboard-cache-status]' && !status.removed && root.innerHTML.includes('data-dashboard-cache-status')) return status;
      if (selector === '.compact-dashboard' && root.innerHTML.includes('class="compact-dashboard"')) return dashboard;
      return null;
    };
    root.querySelectorAll = selector => selector === '[data-action="meal"]' && root.innerHTML.includes('data-action="meal"') ? cards : [];
  }});
  await waitFor(() => network.calls.has('list'), 'background refresh after cache lookup');
  return {page, network, stores, status, cards, dashboard};
}

test('restoring from cache paints dates, rows and people before the first request and leaves only this session’s cache', async () => {
  const {page, network, stores} = await openSaved();
  const html = network.screens[0];
  assert.match(html, /Your dates/);
  assert.match(html, /class="next-up[ "]/);
  assert.match(html, /data-id="new-poll"[^>]*class="dash-row"/);
  assert.match(html, /Joan/);
  assert.match(html, /Jae/);
  assert.match(html, /Updating…/);
  assert.match(html, /role="status"/);
  assert.match(html, /aria-live="polite"/);
  assert.doesNotMatch(html, /planner-skeleton|Want to connect your calendar/);
  assert.ok(page.renders.every(screen => !screen.includes('planner-skeleton')));
  assert.deepEqual([...network.calls.keys()].sort(), ['calendar-status','list','lists-get','notifications-count']);
  assertPurged(stores, [prefix + owner(session.token)]);
  await network.respond('list', meals);
  await page.run('initialSignIn');
});

test('focus and visibility events cannot start account requests during the cache lookup', async () => {
  const stores = await savedPage(), network = heldRequests();
  const hashing = Promise.withResolvers();
  const page = await plannerPage(network.reply, {...stores, duringBoot:true, crypto:{subtle:{digest:() => hashing.promise}}});
  page.window.emit('focus', {});
  page.document.emit('visibilitychange', {});
  assert.equal(page.requests.length, 0);
  hashing.resolve(Uint8Array.from(createHash('sha256').update(session.token).digest()).buffer);
  await network.respond('list', meals);
  await page.run('initialSignIn');
  assert.match(network.screens[0], /Updating…/);
});

test('the fresh list replaces the root only when its visible fields changed', async () => {
  for (const changed of [false,true]) {
    const {page, network, status} = await openSaved();
    const firstPaint = page.renders.length;
    const fresh = [{...guest, myVote:{attendance:'maybe'}}, {...poll, title:changed ? 'New visible title' : poll.title}];
    await network.respond('list', fresh);
    await page.run('initialSignIn');
    await network.respond('calendar-status', {connections:[{status:'connected'}]});
    await network.respond('lists-get', {account:'account-A', lists:[]});
    await network.respond('invitations-list', []);
    await tick();
    assert.equal(page.renders.length - firstPaint, changed ? 1 : 0);
    if (changed) assert.match(page.root.innerHTML, /New visible title/);
    assert.equal(page.run('state.meals[0].myVote.attendance'), 'maybe');
    assert.equal(page.run('state.dashboardStale'), false);
    assert.ok(status.removed || !page.root.innerHTML.includes('data-dashboard-cache-status'));
    assert.equal(page.renders.some(screen => screen.includes('planner-skeleton')), false);
  }
});

test('an early calendar response waits for fresh dinners before offering onboarding', async () => {
  const {page, network, stores, dashboard} = await openSaved();
  const firstPaint = page.renders.length;
  await network.respond('calendar-status', {connections:[]});
  await tick();
  assert.deepEqual(dashboard.offers, []);
  assert.equal(stores.localStorage.getItem('enkai-calendar-offer-seen'), null);
  await network.respond('list', meals);
  await page.run('initialSignIn');
  assert.equal(page.renders.length, firstPaint);
  assert.equal(dashboard.offers.length, 1);
  assert.match(dashboard.offers[0], /Want to connect your calendar/);
});

test('late invitations appear next to the existing dinners without repainting the dashboard', async () => {
  const {page, network} = await openSaved();
  const firstPaint = page.renders.length;
  await network.respond('list', meals);
  await page.run('initialSignIn');
  const inserts = [], find = page.root.querySelector;
  page.root.querySelector = selector => selector === '.compact-dashboard .next-dinner, .first-dinner'
    ? {insertAdjacentHTML:(position, markup) => inserts.push({position, markup})} : find(selector);
  const invite = 'e054b4a6-5454-4bbd-9264-755577b63be6';
  await network.respond('invitations-list', [{invite, hostName:'Ali', title:'Friday supper'}]);
  await tick();
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].position, 'beforebegin');
  assert.match(inserts[0].markup, /Invitations[\s\S]*Friday supper/);
  assert.ok(inserts[0].markup.includes('data-action="social-open-invite" data-id="' + invite + '"'));
  assert.equal(page.renders.length, firstPaint);
});

test('tapping a cached dinner waits for the live list before opening a full detail', async () => {
  const {page, network, cards} = await openSaved();
  page.click('meal', guest.id);
  assert.equal(page.panel.open, false);
  assert.equal(page.run('activeMeal'), null);
  assert.equal(page.run('pendingMealId'), guest.id);
  assert.match(cards[0].wait, /Updating…/);
  assert.equal(cards[0]['aria-busy'], 'true');
  assert.equal(cards[1].wait, '');
  await network.respond('list', [{...guest, myVote:{attendance:'going'}}]);
  await page.run('initialSignIn');
  assert.equal(page.panel.open, true);
  assert.match(page.panel.innerHTML, /Your RSVP: Going/);
});

test('a dinner selected from My Circle shows its wait badge inside the open panel and opens on refresh', async () => {
  const {page, network} = await openSaved();
  page.window.scrollTo = () => {};
  page.run("navigatePlanner('wishlist','people')");
  page.click('social-invite-friend');
  assert.match(page.panel.innerHTML, /data-action="meal" data-id="new-poll"/);
  const button = dinnerButton(poll), find = page.panel.querySelector, all = page.panel.querySelectorAll;
  page.panel.querySelectorAll = selector => selector === '[data-action="meal"]' ? [button] : all(selector);
  page.panel.querySelector = selector => selector === '[data-meal-updating]' ? button.querySelector(selector) : find(selector);
  page.click('meal', poll.id);
  assert.equal(page.run('activeMeal'), null);
  assert.match(button.wait, /Updating…/);
  const invite = 'ea036dd6-a105-4c48-8c82-94ed2c706f2d';
  await network.respond('list', [guest, {...poll, invite, selectedTime:guest.selectedTime, restaurant:'Cedar'}]);
  await page.run('initialSignIn');
  assert.equal(page.panel.open, true);
  assert.match(page.panel.innerHTML, /data-form="manage"/);
  assert.equal(page.run('activeMeal.invite'), invite);
});

test('a failed list keeps saved dinners and reports an unavailable tapped dinner', async () => {
  for (const offline of [false,true]) {
    const {page, network, stores, status} = await openSaved();
    const previous = stores.localStorage.getItem(prefix + owner(session.token));
    page.click('meal', guest.id);
    if (offline) network.calls.get('list').reject(Error('offline'));
    else await network.respond('list', {error:'server error'}, 503);
    await page.run('initialSignIn');
    assert.equal(page.run('credential'), session.token);
    assert.equal(page.run('state.dashboardStale'), true);
    assert.equal(page.run('activeMeal'), null);
    assert.match(page.root.innerHTML, /Book club/);
    assert.equal(status.textContent, 'Showing saved dinners');
    assert.match([page.notice.textContent, page.dialogNotice.textContent, page.panel.innerHTML].join(' '), /couldn[’']t load/i);
    assert.equal(stores.localStorage.getItem(prefix + owner(session.token)), previous);
  }
});

test('sign-out and an unauthorized list each clear both dashboard caches and reject old data', async () => {
  for (const action of ['signout','401']) {
    const {page, network, stores} = await openSaved();
    leftoverKeys(stores);
    if (action === 'signout') {
      await page.run('signOut()');
      await network.respond('list', meals);
    } else {
      await network.respond('list', {}, 401);
    }
    await page.run('initialSignIn');
    assert.equal(page.run('credential'), '');
    assert.equal(page.run('state.meals.length'), 0);
    assertPurged(stores);
    assert.equal(stores.localStorage.getItem('nocturne-planner-session'), null);
    assert.doesNotMatch(page.root.innerHTML, /Book club|Showing saved dinners/);
  }
});

test('switching session removes old keys from both stores and an old list cannot restore them', async () => {
  const {page, network, stores} = await openSaved();
  leftoverKeys(stores);
  await page.run("storeSession('session-B', false)");
  await network.respond('list', meals);
  await page.run('initialSignIn');
  await waitFor(() => !stores.localStorage.getItem(prefix + owner(session.token)), 'session switch cleanup');
  assertPurged(stores);
  assert.equal(JSON.parse(stores.sessionStorage.getItem('enkai-tab-session')).token, 'session-B');
  assert.equal(page.run('state.meals.length'), 0);
});

test('boot without a session removes leftover account dashboards without making a request', async () => {
  const stores = {localStorage:storage(), sessionStorage:storage()};
  leftoverKeys(stores);
  const page = await plannerPage(undefined, stores);
  assert.equal(page.requests.length, 0);
  assertPurged(stores);
});
