const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {planner, section} = require('./helpers/dinner-render.cjs');

function settingsPage(provider, respond) {
  const calls = [];
  const context = vm.createContext({
    provider, credential: 'session-A', endpoint: 'https://synthetic.invalid',
    calendarSettingsMarkup: () => '', calendarSettingsSummary: () => 'Not connected',
    document: {body: {dataset: {plannerTheme: 'supper-club'}}}, panel: {querySelector: () => null}, savedSession: () => null,
    fetch: async (_, options) => {
      const body = JSON.parse(options.body);
      calls.push({body, authorization: options.headers.Authorization});
      return respond();
    },
  });
  vm.runInContext(section(planner, 'const escape =', '\nconst format ='), context);
  vm.runInContext(fs.readFileSync('planner-social.js', 'utf8'), context);
  vm.runInContext(section(planner, 'async function api(', '\nasync function refresh('), context);
  vm.runInContext(section(planner, 'const settingsSectionsKey =', '\nfunction showDeleteAccount('), context);
  function mount() {
    const html = context.settings();
    const summary = {textContent: 'Sign-in details, sign out'};
    const container = {isConnected: true, closest: () => ({querySelector: () => summary}),
      innerHTML: html.match(/<div data-account-info>([\s\S]*?)<\/div>/)[1]};
    return {container, summary, loaded: context.loadAccountInfo(container)};
  }
  return {context, calls, mount};
}

test('Settings loads account information once per credential and refreshes it after a link', async () => {
  let info = {provider: 'microsoft', email: '<one>&@example.com', linked: true};
  const page = settingsPage('microsoft', () => Response.json(info));
  const first = page.mount(), second = page.mount();
  assert.match(first.container.innerHTML, /Signed in with Microsoft/);
  first.container.isConnected = false;
  await Promise.all([first.loaded, second.loaded]);
  assert.doesNotMatch(first.container.innerHTML, /Also linked/);
  assert.equal(first.summary.textContent, 'Sign-in details, sign out');
  assert.equal(second.summary.textContent, '<one>&@example.com');
  assert.match(second.container.innerHTML, /Signed in as &lt;one&gt;&amp;@example.com with Microsoft/);
  assert.match(second.container.innerHTML, /Also linked: Google/);
  assert.doesNotMatch(second.container.innerHTML, /data-action="link-/);
  const cached = page.mount();
  await cached.loaded;
  assert.deepEqual(page.calls, [{body: {action: 'account-info', includeAiCapabilities: true}, authorization: 'Bearer session-A'}]);

  page.context.clearSocialData();
  info = {provider: 'microsoft', email: null, linked: false};
  const unlinked = page.mount();
  await unlinked.loaded;
  assert.match(unlinked.container.innerHTML, /Signed in with Microsoft/);
  assert.match(unlinked.container.innerHTML, /data-action="link-google">Link Google account/);
  assert.equal(page.calls.length, 2);
});

test('Settings ignores results for a previous account and displays the verified provider', async () => {
  let release;
  const page = settingsPage('microsoft', () => new Promise(resolve => { release = resolve; }));
  const previous = page.mount();
  const finishPrevious = release;
  page.context.clearSocialData();
  page.context.credential = 'session-B';
  const current = page.mount();
  release(Response.json({provider: 'google', email: 'new@example.com', linked: true}));
  finishPrevious(Response.json({provider: 'microsoft', email: 'old@example.com', linked: true}));
  await Promise.all([previous.loaded, current.loaded]);
  assert.doesNotMatch(previous.container.innerHTML, /old@example.com/);
  assert.match(current.container.innerHTML, /Signed in as new@example.com with Google/);
  assert.match(current.container.innerHTML, /Also linked: Microsoft/);
});

test('an unavailable or malformed account-info quietly preserves the sign-in and retries on the next visit', async () => {
  for (const fail of [
    () => Response.json({error: 'old function'}, {status: 400}),
    () => Response.json({error: 'expired'}, {status: 401}),
    () => Response.json({}),
    () => { throw Error('offline'); },
  ]) {
    let online = false;
    const page = settingsPage('google', () => online ? Response.json({provider:'google', email:null, linked:true}) : fail());
    const fallback = page.mount();
    await fallback.loaded;
    assert.match(fallback.container.innerHTML, /Signed in with Google/);
    assert.match(fallback.container.innerHTML, /Link Microsoft account/);
    assert.doesNotMatch(fallback.container.innerHTML, /old function|expired|offline|Also linked/);
    assert.equal(page.context.credential, 'session-A');
    online = true;
    const recovered = page.mount();
    await recovered.loaded;
    assert.match(recovered.container.innerHTML, /Also linked: Microsoft/);
    assert.equal(page.calls.length, 2);
  }
});
