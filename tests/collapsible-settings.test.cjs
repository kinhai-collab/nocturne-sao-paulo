const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {plannerPage, storage} = require('./helpers/planner-page.cjs');

const ids = ['account', 'appearance', 'calendars', 'diet', 'notifications', 'planning'];
const key = 'enkai-settings-sections-v1';

function checkSectionMarkup(html, openIds) {
  const sections = [...html.matchAll(/data-settings-section="([^"]+)"/g)];
  assert.deepEqual(sections.map(match => match[1]), ids);
  for (const [index, match] of sections.entries()) {
    const id = match[1], open = openIds.includes(id);
    const section = html.slice(match.index, sections[index + 1]?.index);
    const button = section.match(/<button\b[^>]*data-action="toggle-settings-section"[^>]*>/)?.[0];
    assert.ok(button, id);
    assert.match(button, /type="button"/);
    assert.ok(button.includes('aria-expanded="' + open + '"'), id);
    assert.ok(button.includes('aria-controls="settings-body-' + id + '"'), id);
    const body = section.match(/<[^>]*\bdata-settings-body\b[^>]*>/)?.[0];
    assert.ok(body?.includes('id="settings-body-' + id + '"'), id);
    assert.equal(/\shidden(?=[\s=>])/.test(body), !open, id);
    assert.match(section, /data-settings-summary/);
  }
}

test('Settings renders six collapsed button-controlled sections and a separate privacy link', async () => {
  const page = await plannerPage();
  page.run('calendarAccount = {connections:[]}');
  page.signIn();
  const html = page.root.innerHTML;
  checkSectionMarkup(html, []);
  assert.match(html, /Sign-in details, sign out/);
  assert.match(html, /Tap to view/);
  assert.match(html, /Not connected/);
  assert.match(html, /Only inside Enkai: no email or push/);
  assert.match(html, /Preferences, friends &amp; groups, calendar blocks/);
  assert.match(html, /<\/section>\s*<a [^>]*href="privacy\.html"[^>]*>Privacy &(?:amp;)? account information<\/a>/);
});

test('a new planner restores only remembered open Settings sections', async () => {
  const localStorage = storage();
  localStorage.setItem(key, JSON.stringify({appearance:true, account:false, diet:true}));
  const page = await plannerPage(undefined, {localStorage});
  page.signIn();
  checkSectionMarkup(page.root.innerHTML, ['appearance', 'diet']);
  // A second tab can change the saved choices while this planner is open.
  localStorage.setItem(key, JSON.stringify({planning:true}));
  page.run("view='dashboard'; render()");
  page.signIn();
  checkSectionMarkup(page.root.innerHTML, ['planning']);
});

let chromium;
try { ({chromium} = require('playwright-core')); } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}
const chromePath = process.env.ProgramFiles &&
  path.join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe');
const channel = process.env.ENKAI_TEST_BROWSER || (chromePath && fs.existsSync(chromePath) ? 'chrome' : undefined);
const executablePath = chromium?.executablePath();

test('Settings keeps drafts and independent sections through updates, theme changes and reloads', {
  skip: (!chromium || (!channel && !fs.existsSync(executablePath))) && 'Requires Playwright and a Chromium browser',
}, async () => {
  const browser = await chromium.launch(channel ? {channel} : {executablePath});
  try {
    const page = await browser.newPage({viewport:{width:390, height:844}});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const account = Promise.withResolvers();
    const email = 'dinner.settings@example.com';
    const api = {
      list:[], 'lists-get':{lists:[], items:[]}, 'invitations-list':[],
      'account-info':{provider:'google', linked:false, email,
        aiCapabilities:{flags:{ai_signals:true, ai_explanations:true}, consent:'declined'}},
      'profile-get':{profile:{bio:'', name:'Dinner guest'}},
      'ai-profile-get':{learningEnabled:true, items:[]},
      'calendar-status':{connections:[{provider:'google', status:'connected', email}]},
      'diet-get':{diet:{tags:['vegetarian'], note:'Saved note'}},
    };
    await page.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (request.method() === 'POST' && url.pathname.endsWith('/meal-planner')) {
        const payload = request.postDataJSON();
        if (payload.action === 'account-info') await account.promise;
        if (payload.action === 'diet-save') api['diet-get'] = {diet:{tags:payload.tags, note:payload.note}};
        return route.fulfill({json:payload.action === 'diet-save' ? api['diet-get'] : api[payload.action] || {}});
      }
      if (url.origin === 'https://planner.test') {
        const file = path.join(__dirname, '..', url.pathname);
        return fs.existsSync(file) ? route.fulfill({path:file}) : route.fulfill({status:404});
      }
      return route.abort();
    });
    await page.addInitScript(() => {
      sessionStorage.setItem('enkai-tab-session', JSON.stringify({token:'settings-fixture', provider:'google'}));
      localStorage.setItem('enkai-calendar-offer-seen','1');
    });
    await page.goto('https://planner.test/planner.html?theme=supper-club');
    await page.locator('header [data-view=settings]').click();
    const settings = page.locator('[data-settings-view]');
    const section = id => settings.locator('[data-settings-section="' + id + '"]');
    const button = id => section(id).locator('button[data-action="toggle-settings-section"]');
    const body = id => section(id).locator('[data-settings-body]');
    const summary = id => section(id).locator('[data-settings-summary]');
    await settings.waitFor();
    for (const id of ids) {
      assert.equal(await button(id).getAttribute('aria-expanded'), 'false', id);
      assert.equal(await body(id).isVisible(), false, id);
    }
    await button('account').press('Enter');
    await button('diet').press('Space');
    assert.equal(await button('account').getAttribute('aria-expanded'), 'true');
    assert.equal(await button('diet').getAttribute('aria-expanded'), 'true');
    const note = body('diet').locator('[name=dietNote]');
    await note.fill('Unsaved diet edit');
    await body('diet').locator('[value=vegan]').check();
    const bio = body('account').locator('#food-bio');
    await bio.fill('Unsaved bio edit');
    assert.equal(await summary('account').innerText(), 'Dinner guest');
    account.resolve();
    await summary('account').filter({hasText:email}).waitFor();
    const allIds = ['account', 'taste-profile', 'restaurant-explanations', ...ids.slice(1)];
    assert.deepEqual(await settings.locator('[data-settings-section]').evaluateAll(nodes =>
      nodes.map(node => node.dataset.settingsSection)), allIds);
    assert.equal(await bio.evaluate(el => el === document.activeElement), true);
    assert.equal(await summary('restaurant-explanations').innerText(), 'OpenAI explanations: Off');
    await summary('taste-profile').filter({hasText:'Learning on'}).waitFor();
    assert.equal(await body('taste-profile').isVisible(), false);
    assert.equal(await body('restaurant-explanations').isVisible(), false);
    await button('taste-profile').click();
    assert.equal(await summary('diet').innerText(), 'Vegetarian');
    assert.match(await summary('calendars').innerText(), /Google connected.*Outlook not connected/);

    const otherSections = ['restaurant-explanations', 'calendars', 'notifications', 'planning'];
    for (const id of ['appearance', ...otherSections]) await button(id).click();
    for (const [theme, label] of [['after-hours','After Hours'], ['supper-club','Supper Club']]) {
      await body('appearance').getByRole('button', {name:label}).click();
      assert.equal(await page.locator('body').getAttribute('data-planner-theme'), theme);
      assert.equal(await summary('appearance').innerText(), label);
      for (const width of [390, 1280]) {
        await page.setViewportSize({width, height:844});
        const metrics = await settings.evaluate(root => ({
          pageWidth:document.documentElement.scrollWidth,
          overflowing:Array.from(root.querySelectorAll('*')).filter(el => el.getBoundingClientRect().right > window.innerWidth).map(el => el.id || el.className || el.tagName).slice(0, 10),
          width:root.getBoundingClientRect().width,
          clippedSummaries:Array.from(root.querySelectorAll('[data-settings-summary]'))
            .filter(el => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight)
            .map(el => el.textContent),
          heights:Array.from(root.querySelectorAll('button[data-action="toggle-settings-section"]'), b => b.getBoundingClientRect().height),
        }));
        assert.ok(metrics.pageWidth <= width, theme + ' at ' + width + ': ' + JSON.stringify(metrics));
        assert.deepEqual(metrics.overflowing, []);
        assert.deepEqual(metrics.clippedSummaries, [], theme + ' at ' + width);
        assert.ok(metrics.heights.every(height => height >= 44));
        if (width === 1280) assert.ok(metrics.width < 1100);
      }
    }
    for (const id of otherSections) await button(id).click();
    await page.evaluate(() => render());
    assert.equal(await note.inputValue(), 'Unsaved diet edit');
    assert.equal(await bio.inputValue(), 'Unsaved bio edit');
    assert.equal(await body('diet').locator('[value=vegan]').isChecked(), true);
    await body('diet').getByRole('button', {name:'Save and share with my hosts'}).click();
    await body('diet').getByText('Your diet is saved and shared with your hosts.').waitFor();
    assert.match(await summary('diet').innerText(), /Vegetarian.*Vegan|2 preferences/);
    await button('account').click();
    assert.equal(await body('account').isVisible(), false);
    assert.equal(await body('diet').isVisible(), true);
    const remembered = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
    assert.equal(remembered.diet, true);
    assert.equal(remembered.appearance, true);
    assert.ok(!remembered.account);
    assert.equal(remembered['taste-profile'], true);
    assert.ok(Object.entries(remembered).every(([id,value]) => allIds.includes(id) && typeof value === 'boolean'));
    await page.reload();
    await page.locator('header [data-view=settings]').click();
    for (const id of allIds) {
      const open = ['diet','appearance','taste-profile'].includes(id);
      assert.equal(await button(id).getAttribute('aria-expanded'), String(open), id);
      assert.equal(await body(id).isVisible(), open, id);
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
