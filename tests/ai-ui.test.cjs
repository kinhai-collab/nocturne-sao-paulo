const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {planner, section, loadMealLabels} = require('./helpers/dinner-render.cjs');
const {settingsHelpers, wireSettingsToggles} = require('./helpers/settings-sections.cjs');
const ai = fs.readFileSync('planner-ai.js', 'utf8');
const social = fs.readFileSync('planner-social.js', 'utf8');
const escape = section(planner, 'const escape =', '\nconst format =');

test('anonymous, nonmember and flag-off dinner views issue no AI action and create no panel', async () => {
  let lookups = 0;
  const meal = {id: 'dinner'};
  const context = vm.createContext({activeMeal: meal, credential: '', socialEpoch: 0, panel: {open: true},
    state: {meals: []}, meal, anchor: {isConnected: true},
    readAccountInfo: async () => { lookups++; return {}; }});
  vm.runInContext(ai, context);
  const render = () => vm.runInContext('plannerAi.dinner(meal, anchor)', context);
  await render();
  context.credential = 'session';
  await render();
  assert.equal(lookups, 0);
  context.state.meals = [meal];
  await render();
  assert.equal(lookups, 1);
  assert.doesNotMatch(planner, /plannerAi\.dinner\s*\(/, 'opening a dinner never invokes Suggestions');
});

let chromium;
try { ({chromium} = require('playwright')); }
catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }

// A detached view surface for the default Node/Deno suite. The browser test
// below exercises the same callbacks through native buttons, dialogs and focus.
function element(tag) {
  return {tag, dataset: {}, children: [], siblings: [], isConnected: true, innerHTML: '', textContent: '',
    classList: {add() {}},
    after(other) { this.siblings.push(other); },
    append(...others) { this.children.push(...others); },
    insertAdjacentHTML(position, markup) {
      assert.equal(position, 'afterend');
      const section = this.nextElementSibling = element('section');
      section.markup = markup;
      section.body = element('div');
      section.summary = element('span');
    },
    closest() { return this; },
    setAttribute() {}, querySelectorAll() { return []; },
    querySelector(selector) {
      if (selector === 'dialog[open]') return this.children.find(child => child.open);
      if (selector === '[data-settings-body]') return this.body;
      if (selector === '[data-settings-summary]') return this.summary;
      return null;
    },
    showModal() { this.open = true; }, close() { this.open = false; this.onclose?.(); },
    remove() { this.isConnected = false; }};
}

test('a persisted decision gates recommendation requests and Settings edits update the account', async () => {
  const tick = () => new Promise(resolve => setImmediate(resolve));
  for (const status of ['declined', 'granted']) {
    const meal = {id: 'A'}, dinner = element('section'), settings = element('section');
    const calls = [], caps = {flags: {ai_signals: true, ai_recommend: true, ai_explanations: true}, consent: null};
    const remembered = status === 'granted' ? {'restaurant-explanations': true} : {};
    let saveConsent, learningEnabled = true, items = [{id: 'old', name: 'Alder', kind: 'vote', createdAt: '2026-11-20'}];
    const context = vm.createContext({credential: 'session', provider: 'google', panel: {open: true},
      activeMeal: meal, state: {meals: [meal]}, document: {createElement: element},
      localStorage: {getItem: key => key === 'enkai-settings-sections-v1' ? JSON.stringify(remembered) : null},
      api: async (action, params) => {
        calls.push({action, params});
        if (action === 'account-info') return {provider: 'google', linked: false, email: null, aiCapabilities: caps};
        if (action === 'ai-consent-set') await new Promise(resolve => {saveConsent = resolve;});
        if (action === 'ai-recommend') return {mode: 'rules', options: [{name: 'Alder', source: 'dinner',
          confidence: 'low', why: 'A dinner option.', tradeoffs: '', aiWritten: false}]};
        if (action === 'ai-profile-get') return {learningEnabled, items};
        if (action === 'ai-profile-set') learningEnabled = params.learningEnabled;
        if (action === 'ai-profile-remove') items = items.filter(item => item.id !== params.id);
        return {ok: true};
      }});
    loadMealLabels(context);
    const ui = vm.runInContext([escape, settingsHelpers, social, ai, 'plannerAi'].join('\n'), context);
    await ui.dinner(meal, dinner);
    const section = dinner.siblings[0], body = section.children[1];
    assert.match(body.innerHTML, /View suggestions/);
    body.onclick();
    const dialog = section.children.find(child => child.open);
    assert.match(dialog.innerHTML, /OpenAI[\s\S]*Allow[\s\S]*Not now/);
    const click = dialog.onclick({target: {closest: () => ({dataset: {consent: status}})}});
    assert.deepEqual(calls.map(call => call.action), ['account-info', 'ai-consent-set']);
    assert.equal(calls[1].params.status, status);
    saveConsent(); await click; await tick();
    assert.equal(caps.consent, status);
    assert.equal(calls.at(-1).action, 'ai-recommend');
    assert.match(body.innerHTML, /A dinner option/);
    assert.doesNotMatch(body.innerHTML, /Written with AI/);
    await ui.dinner(meal, element('section'));
    assert.equal(calls.filter(call => call.action === 'ai-consent-set').length, 1);

    ui.settings(settings, caps); await tick();
    const taste = settings.nextElementSibling, explanations = taste.nextElementSibling;
    for (const [card, id, title] of [[taste, 'taste-profile', 'Your taste profile'],
      [explanations, 'restaurant-explanations', 'Restaurant explanations']]) {
      const button = card.markup.match(/<button\b[^>]*>/)[0];
      assert.match(button, /type="button"/);
      assert.ok(button.includes(`aria-expanded="${Boolean(remembered[id])}"`));
      const bodyId = button.match(/aria-controls="([^"]+)"/)[1];
      const body = card.markup.match(new RegExp('<div\\b[^>]*id="' + bodyId + '"[^>]*>'))[0];
      assert.equal(/\bhidden\b/.test(body), !remembered[id]);
      assert.ok(card.markup.includes(title));
    }
    const profile = taste.body.children[0], permission = explanations.body.children[0];
    assert.equal(permission.textContent, 'OpenAI explanations · ' + (status === 'declined' ? 'Off' : 'Allowed'));
    assert.equal(explanations.summary.textContent, 'OpenAI explanations: ' + (status === 'declined' ? 'Off' : 'Allowed'));
    assert.equal(taste.summary.textContent, 'Learning on');
    assert.match(profile.innerHTML, /role="switch" data-learning checked/);
    assert.match(profile.innerHTML, /Voted for · Alder[\s\S]*<time datetime="2026-11-20/);
    profile.onchange({target: {matches: () => true, checked: false}}); await tick();
    assert.equal(learningEnabled, false);
    assert.equal(taste.summary.textContent, 'Learning off');
    profile.onclick({target: {closest: () => ({hasAttribute: name => name === 'data-remove', dataset: {remove: 'old'}})}});
    await tick();
    assert.match(profile.innerHTML, /No items in your taste profile/);
  }
});

async function pageFixture(browser, viewport) {
  const page = await browser.newPage({viewport, offline: true, serviceWorkers: 'block'});
  await page.route('**/*', route => route.abort());
  await page.setContent(`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'">
    <meta name="viewport" content="width=device-width,initial-scale=1"></head>
    <body><main><section data-settings-section="account"><div data-account-info></div></section></main>
    <dialog id="panel" aria-label="Dinner details"><section id="dinner-where"><h2>Where</h2></section></dialog></body></html>`);
  await page.addStyleTag({content: fs.readFileSync('planner.css', 'utf8')});
  await page.addScriptTag({path: 'meal-name.js'});
  await page.addScriptTag({path: 'meal-time.js'});
  await page.addScriptTag({content: section(planner, 'const mealZone =', 'const mealDateTime =')});
  await page.addScriptTag({content: [escape, settingsHelpers, social, ai].join('\n')});
  await page.evaluate(wireSettingsToggles);
  await page.evaluate(() => {
    window.credential = 'session-A';
    window.provider = 'google';
    window.panel = document.querySelector('#panel');
    window.activeMeal = {id: 'dinner-A', version: 1};
    window.state = {meals: [activeMeal]};
    window.flags = {ai_signals: true, ai_recommend: true, ai_explanations: true};
    window.server = {consent: null, modelCalls: 0, learning: true, calls: [], items: [
      {id: '1', kind: 'suggest', name: 'Garden', createdAt: '2026-12-02T14:00:00Z'},
      {id: '2', kind: 'vote', name: 'Cedar', createdAt: '2026-11-01T12:00:00Z'}]};
    window.api = async (action, body = {}) => {
      server.calls.push({action, body});
      if (window.delay === action) await new Promise(resolve => {window.release = resolve;});
      if (action === 'account-info') return {provider: 'google', email: null, linked: false,
        aiCapabilities: {flags, consent: server.consent}};
      if (action === 'ai-consent-set') server.consent = body.status;
      if (action === 'ai-profile-get') return {learningEnabled: server.learning, items: server.items};
      if (action === 'ai-profile-set') server.learning = body.learningEnabled;
      if (action === 'ai-profile-remove') server.items = server.items.filter(item => item.id !== body.id);
      if (action === 'ai-profile-clear') server.items = [];
      if (action === 'ai-recommend') {
        if (server.consent === 'granted') server.modelCalls++;
        return {mode: server.consent === 'granted' ? 'ai' : 'rules', options: [
          {name: '<Garden & Table>', source: 'dinner', placeId: 'p&q=1', confidence: 'high',
            why: 'Already an option', tradeoffs: 'Farther away', aiWritten: server.consent === 'granted'},
          {name: 'x'.repeat(100), source: 'list', confidence: 'low', why: 'On your list', tradeoffs: '', aiWritten: false}]};
      }
      return {ok: true};
    };
    window.openDinner = () => {
      panel.innerHTML = '<section id="dinner-where"><h2>Where</h2></section>';
      if (!panel.open) panel.showModal();
      return plannerAi.dinner(activeMeal, panel.querySelector('#dinner-where'));
    };
    window.openSettings = () => {
      if (panel.open) panel.close();
      return loadAccountInfo(document.querySelector('[data-account-info]'));
    };
  });
  return page;
}

test('offline browser covers consent, rules cards, profile controls, late reads and mobile widths', {
  skip: !chromium && 'Playwright is unavailable', timeout: 90000
}, async () => {
  const browser = await chromium.launch({channel: process.env.ENKAI_TEST_BROWSER || undefined, headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND']});
  try {
    const qa = JSON.parse(fs.readFileSync('tests/mobile-qa.json', 'utf8'));
    for (const viewport of qa.mobile_viewports) {
      for (const theme of qa.themes) {
        const page = await pageFixture(browser, viewport);
        await page.evaluate(theme => { document.body.dataset.plannerTheme = theme; return openDinner(); }, theme);
        await page.getByRole('button', {name: 'View suggestions'}).click();
        const consent = page.getByRole('dialog', {name: 'Restaurant explanations'});
        assert.match(await consent.innerText(), /OpenAI[\s\S]+calendar events, email, phone number or contacts/);
        assert.deepEqual(await page.evaluate(() => server.calls.map(call => call.action)), ['account-info']);
        await consent.getByRole('button', {name: 'Not now'}).click();
        await page.getByRole('heading', {name: '<Garden & Table>'}).waitFor();
        assert.equal(await page.evaluate(() => server.modelCalls), 0);
        assert.equal(await page.getByText('Written with AI').count(), 0);
        assert.equal(await page.getByRole('link', {name: 'View on Maps'}).count(), 1);
        assert.match(await page.getByRole('link', {name: 'View on Maps'}).getAttribute('href'), /query_place_id=p%26q%3D1$/);
        assert.match(await page.locator('article').first().innerText(), /Farther away[\s\S]*Date option · high confidence/);
        assert.deepEqual(await page.locator('article button').allTextContents(), ['Not for us', 'Not for us']);
        assert.equal(await page.evaluate(() => panel.scrollWidth <= panel.clientWidth &&
          document.documentElement.scrollWidth <= innerWidth && innerWidth === window.visualViewport.width), true);
        await page.locator('article button').first().click();
        await page.getByText('Suggestion dismissed.').waitFor();
        assert.deepEqual(await page.evaluate(() => server.calls.at(-1)), {action: 'ai-dismiss',
          body: {id: 'dinner-A', name: '<Garden & Table>', placeId: 'p&q=1'}});
        await page.close();
      }
    }

    const page = await pageFixture(browser, qa.mobile_viewports[0]);
    await page.evaluate(() => openSettings());
    const taste = page.getByRole('button', {name: /Your taste profile/});
    assert.equal(await taste.getAttribute('aria-expanded'), 'false');
    await taste.click();
    const learning = page.getByRole('switch', {name: 'Learn from my restaurant choices'});
    assert.equal(await learning.isChecked(), true);
    assert.match(await page.locator('time').first().innerText(), /2026/);
    await learning.uncheck();
    await page.getByText(/Learning is off\. You can delete/).waitFor();
    assert.equal(await page.evaluate(() => server.learning), false);
    await page.getByRole('button', {name: 'Remove Suggested · Garden'}).click();
    await page.getByText('Item removed.').waitFor();
    assert.deepEqual(await page.evaluate(() => server.items.map(item => item.id)), ['2']);
    await page.getByText('Delete all', {exact: true}).click();
    await page.getByRole('button', {name: 'Delete all items'}).click();
    await page.getByText('No items in your taste profile.').waitFor();
    await page.getByRole('button', {name: /Restaurant explanations/}).click();
    await page.getByRole('button', {name: 'Change permission'}).click();
    await page.getByRole('button', {name: 'Allow', exact: true}).click();
    await page.getByText('OpenAI explanations · Allowed').waitFor();
    await page.evaluate(() => openDinner());
    assert.equal(await page.getByText('Written with AI').count(), 1);
    assert.equal(await page.evaluate(() => server.modelCalls), 1);
    await page.evaluate(() => {state.meals = []; plannerAi.refreshDinner();});
    assert.equal(await page.locator('#panel article').count(), 0);

    for (const transition of ['dinner', 'account', 'membership']) {
      await page.evaluate(() => {
        window.delay = 'ai-recommend';
        activeMeal = state.meals[0] = {id: 'dinner-A', version: 1};
        window.release = null;
        window.pending = openDinner();
      });
      await page.waitForFunction(() => typeof release === 'function');
      await page.evaluate(transition => {
        if (transition === 'dinner') activeMeal = {id: 'dinner-B'};
        if (transition === 'membership') state.meals = [];
        if (transition === 'account') {clearSocialData(); credential = 'session-B';}
        window.delay = null; release(); return pending;
      }, transition);
      assert.equal(await page.locator('#panel article').count(), 0, transition);
    }
    await page.close();
  } finally { await browser.close(); }
});
