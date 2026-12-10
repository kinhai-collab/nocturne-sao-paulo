const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {planner, mobile, section} = require('./helpers/dinner-render.cjs');

function plannerPage(query, stored = {}, signedIn = true) {
  const location = new URL('https://enkai.example/planner.html' + query);
  const entries = [location.href], values = new Map(Object.entries(stored));
  const listeners = {}, scrolls = [];
  let position = 0;
  const tabs = ['dashboard', 'discover', 'wishlist', 'settings'].map(view => ({
    dataset: {view}, setAttribute(key, value) { this[key] = value; }, removeAttribute(key) { delete this[key]; }
  }));
  const context = vm.createContext({
    URL, URLSearchParams, location,
    history: {
      state: {returnTo: 'guide'},
      replaceState(state, _, url) { this.state = state; entries[position] = location.href = url.href; },
      pushState(state, _, url) { this.state = state; entries.splice(++position, Infinity, url.href); location.href = url.href; }
    },
    sessionStorage: {getItem: key => values.get(key), setItem: (key, value) => values.set(key, value)},
    window: {addEventListener(type, fn) { listeners[type] = fn; }, scrollTo: (...args) => scrolls.push(args)},
    document: {title: 'Enkai · Meal planner', querySelector: () => tabs[3], querySelectorAll: () => tabs},
    root: {innerHTML: '', querySelector: () => null}, panel: {open: false, close() { this.open = false; }},
    state: {meals: []}, credential: signedIn ? 'test-session' : '', restoringSignIn: false,
    invite: null, invitationPreview: null, inviteError: '', pendingMealId: null, activeMeal: null,
    persistOpenDraft() {}, loadAccountPlaceLists() {}, refreshCalendars() {}, mountSavedPeople() {},
    syncPinnedActionLayout() {}, syncGuideSaves() {}, readPlanDraft: () => null,
    privateImportMarkup: () => '', savedPeopleMarkup: () => '<div>People content</div>',
    privateListsMarkup: () => '<div>Places content</div>', discoverView: () => '', dashboard: () => ''
  });
  vm.runInContext(section(mobile, 'const plannerTabs', '\nfunction readPlanDraft('), context);
  vm.runInContext('let {view, segment: savedSegment} = readPlannerRoute();', context);
  vm.runInContext(section(planner, 'function wishlist(', '\nfunction settings('), context);
  vm.runInContext(section(planner, 'function render(', '\nfunction timeZoneSelector('), context);
  vm.runInContext(section(planner, "window.addEventListener('popstate',", "\npanel.addEventListener('cancel',event=>{"), context);
  context.render();
  return {context, entries, location, values, tabs, scrolls, traverse(delta) {
    position += delta;
    location.href = entries[position];
    listeners.popstate();
  }};
}

test('planner dock has a navigation landmark, labelled icon buttons, safe area and dialog/invitation hiding', () => {
  const html = fs.readFileSync('planner.html', 'utf8');
  const dock = html.match(/<nav class="dock" aria-label="Planner">([\s\S]+?)<\/nav>/)[1];
  const buttons = [...dock.matchAll(/data-view="([^"]+)"><svg[^>]*aria-hidden="true"[^>]*>[\s\S]+?<\/svg>([^<]+)<\/button>/g)];
  assert.deepEqual(buttons.map(match => match.slice(1)), [['dashboard', 'Home'], ['discover', 'Discover'], ['wishlist', 'My Circle']]);
  const guides = fs.readFileSync('guide-navigation.js', 'utf8');
  assert.match(guides, /themedLink\('planner\.html\?tab=circle'\)\+'">My Circle<\/a>/);
  const css = fs.readFileSync('planner.css', 'utf8');
  assert.match(css, /:has\(dialog\[open\], \[data-invite-landing\]\) \.dock\s*\{\s*display: none/);
  assert.match(css, /\.dock button\s*\{[^}]*min-height: 52px/);
  assert.match(css, /\.dock\s*\{[^}]*env\(safe-area-inset-bottom\)/);
  assert.match(css, /:focus-visible\s*\{outline:/);
});

test('current and legacy My Circle links open People without adding history or losing callback parameters', () => {
  for (const tab of ['circle', 'saved']) {
    const h = plannerPage('?view=discover&tab=' + tab + '&seg=people&calendar=connected&code=keep#bookmark', {'enkai-saved-segment':'places'});
    assert.equal(h.entries.length, 1);
    assert.equal(h.location.search, '?view=discover&tab=circle&seg=people&calendar=connected&code=keep');
    assert.equal(h.location.hash, '#bookmark');
    assert.equal(h.context.history.state.returnTo, 'guide');
    assert.deepEqual(h.tabs.filter(tab => tab['aria-current']).map(tab => tab.dataset.view), ['wishlist']);
    assert.equal(h.values.get('enkai-saved-segment'), 'people');
    assert.match(h.context.root.innerHTML, /<h1>My Circle<\/h1>/);
    assert.equal(h.context.document.title, 'My Circle · Enkai · Meal planner');
    assert.match(h.context.root.innerHTML, /role="radiogroup" aria-label="My Circle sections"/);
    assert.match(h.context.root.innerHTML, /data-saved-segment="people" checked/);
    assert.match(h.context.root.innerHTML, /People content/);
    h.context.navigatePlanner('discover');
    assert.equal(h.context.document.title, 'Enkai · Meal planner');
    assert.equal(h.location.searchParams.get('tab'), 'discover');
    assert.equal(h.location.searchParams.has('seg'), false);
    assert.equal(h.location.searchParams.get('code'), 'keep');
    assert.equal(h.location.searchParams.get('calendar'), 'connected');
    assert.equal(h.location.hash, '#bookmark');
  }
});

test('tab and segment navigation restore through Back and Forward, active tab retap only scrolls', () => {
  const h = plannerPage('');
  assert.equal(h.location.searchParams.get('tab'), 'home');
  h.context.navigatePlanner('discover');
  h.context.navigatePlanner('wishlist');
  assert.equal(h.location.search, '?tab=circle&seg=places');
  assert.match(h.context.root.innerHTML, /Places content/);
  h.context.navigatePlanner('wishlist', 'people');
  assert.equal(h.location.search, '?tab=circle&seg=people');
  const before = h.context.root.innerHTML;
  h.context.navigatePlanner('wishlist');
  assert.equal(h.entries.length, 4);
  assert.deepEqual(h.scrolls.at(-1), [0, 0]);
  assert.equal(h.context.root.innerHTML, before);
  h.traverse(-1);
  assert.match(h.context.root.innerHTML, /data-saved-segment="places" checked/);
  assert.equal(h.values.get('enkai-saved-segment'), 'places');
  h.traverse(-1);
  assert.equal(h.tabs[1]['aria-current'], 'page');
  h.traverse(1);
  h.traverse(1);
  assert.match(h.context.root.innerHTML, /People content/);
  assert.equal(h.tabs[2]['aria-current'], 'page');
  assert.equal(h.entries.length, 4);
});

test('legacy My Circle links recall the last segment, invalid routes default safely, signed-out Settings opens Home', () => {
  const legacy = plannerPage('?view=wishlist', {'enkai-saved-segment':'people'});
  assert.equal(legacy.location.search, '?tab=circle&seg=people');
  const signedOutCircle = plannerPage('?tab=saved&seg=places', {'enkai-saved-segment':'people'}, false);
  assert.equal(signedOutCircle.location.search, '?tab=circle&seg=places');
  assert.match(signedOutCircle.context.root.innerHTML, /<h1>My Circle<\/h1>[\s\S]*Places content/);
  const invalid = plannerPage('?tab=unknown&seg=unknown', {'enkai-saved-segment':'invalid'});
  invalid.context.navigatePlanner('wishlist');
  assert.match(invalid.context.root.innerHTML, /Places content/);
  const signedOut = plannerPage('?tab=settings', {}, false);
  assert.equal(signedOut.location.searchParams.get('tab'), 'home');
  assert.equal(signedOut.tabs[3].hidden, true);
});
