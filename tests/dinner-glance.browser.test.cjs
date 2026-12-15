const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {baseMeal} = require('./helpers/dinner-render.cjs');

let chromium;
try { ({chromium} = require('playwright')); } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
  if (process.env.ENKAI_TEST_BROWSER) ({chromium} = require('playwright-core'));
}

test('confirmed host and guest dinners fit the 390×844 viewport in both themes', {
  skip: !chromium && 'Requires the browser QA Playwright installation',
}, async () => {
  const browser = await chromium.launch({channel:process.env.ENKAI_TEST_BROWSER || undefined,
    args:['--host-resolver-rules=MAP * ~NOTFOUND']});
  try {
    for (const theme of ['supper-club', 'after-hours']) for (const organizer of [true, false]) {
      const page = await browser.newPage({viewport:{width:390, height:844}, isMobile:true, serviceWorkers:'block',
        hasTouch:true, timezoneId:'America/Los_Angeles'});
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      const meal = baseMeal({id:'00000000-0000-4000-8000-000000000001', version:1, organizer,
        title:'Dinner with friends', status:'Confirmed', restaurant:'Evvai', restaurants:['Evvai'],
        location:'São Paulo', timeZone:'America/Sao_Paulo', selectedTime:'2099-12-20T22:00:00Z',
        times:['2099-12-20T22:00:00Z'], invite:'00000000-0000-4000-8000-000000000002',
        guests:organizer ? ['Sam'] : [],
        attendanceResponses:['Jordan', 'Alex', 'Carmen', 'Iris', 'Jo', 'Priya', 'Noor']
          .map(name => ({name, attendance:'going'}))});
      const api = {list:[meal], 'calendar-status':{connections:[]}, 'calendar-conflicts':{status:'not_connected'},
        'lists-get':{version:1, lists:[], items:[]}, 'targets-list':[], 'dinner-diets':[], 'invitations-list':[]};
      await page.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url());
        if (request.method() === 'POST' && url.pathname.endsWith('/meal-planner')) {
          return route.fulfill({json:api[request.postDataJSON().action] || {}});
        }
        if (url.origin === 'https://planner.test') {
          return route.fulfill({path:path.join(__dirname, '..', decodeURIComponent(url.pathname))});
        }
        return route.abort();
      });
      await page.addInitScript(() => {
        sessionStorage.setItem('enkai-tab-session', JSON.stringify({token:'fixture', provider:'google'}));
        localStorage.setItem('enkai-calendar-offer-seen','1');
      });
      await page.goto('https://planner.test/planner.html?theme=' + theme);
      await page.locator('.next-up').click();
      const detail = page.locator('#panel .dinner-detail');
      await detail.locator('.dinner-detail-photo img').evaluate(image => image.decode());
      const action = detail.locator('.primary:visible');
      assert.equal(await action.count(), 1);
      assert.equal(await action.textContent(), organizer ? 'Share invitation' : 'Save RSVP');
      const bounds = await action.boundingBox();
      assert.ok(bounds.y + bounds.height <= 844 && bounds.height >= 44);
      for (const selector of ['.dinner-detail-photo', '.dinner-glance-date', '.dinner-glance-where',
        '.dinner-glance-who', ...(organizer ? [] : ['.rsvp-options'])]) {
        const box = await detail.locator(selector).boundingBox();
        assert.ok(box && box.y >= 0 && box.y + box.height <= bounds.y,
          theme + ' ' + (organizer ? 'host ' : 'guest ') + selector + ' must fit above pinned action');
        if (selector === '.dinner-detail-photo') assert.ok(box.height >= 380 && box.height <= 420);
      }
      assert.equal(await page.locator('#panel').evaluate(panel => panel.scrollTop), 0);
      const who = detail.locator('.dinner-glance-who > summary');
      const roster = detail.locator('.dinner-roster');
      assert.equal(await who.getAttribute('aria-expanded'), 'false');
      assert.equal(await roster.isVisible(), false);
      await who.click();
      await detail.locator('.dinner-glance-who > summary[aria-expanded=true]').waitFor();
      assert.equal(await roster.locator('li').count(), organizer ? 9 : 8);
      assert.ok(await roster.evaluate(list => list.scrollWidth <= list.clientWidth));
      await roster.locator('li').last().scrollIntoViewIfNeeded();
      const scrolled = await action.boundingBox();
      assert.equal(scrolled.y, bounds.y, 'the action stays pinned with the roster open');
      assert.ok(await page.locator('#panel').evaluate(panel => panel.scrollWidth <= panel.clientWidth));
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
});
