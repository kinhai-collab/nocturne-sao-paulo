const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { renderDinner, baseMeal, first, section, escape, finalPlan, planner, mobile, calendar } = require('./helpers/dinner-render.cjs');
const primaryCount = html => (html.match(/class="[^"]*\bprimary\b[^"]*"/g) || []).length;

test('guest poll and RSVP forms own the single pinned primary after the roster', () => {
  for (const meal of [baseMeal(), baseMeal({ selectedTime: first, restaurant: 'Cedar' })]) {
    const html = renderDinner(meal);
    assert.equal(primaryCount(html), 1);
    assert.match(html, /class="sticky-actions pinned-action">(?:<fieldset class="rsvp-options">[\s\S]*?<\/fieldset>)?<button class="primary" type="submit">Save/);
    assert.doesNotMatch(html, /data-action="dinner-next"/);
    assert(html.indexOf('class="dinner-roster"') < html.indexOf('data-form="respond"'));
    assert.match(html, finalPlan(meal) ? /Will you be joining/ : /When works/);
  }
});

test('receipts offer one Change my response action, which disappears when editing', () => {
  for (const meal of [baseMeal({ myVote: { times: [first], restaurants: ['Cedar'] } }),
    baseMeal({ selectedTime: first, restaurant: 'Cedar', myVote: { attendance: 'going' } })]) {
    const receipt = renderDinner(meal, true);
    assert.equal(primaryCount(receipt), 1);
    assert.match(receipt, /data-action="dinner-next">Change my response/);
    assert.doesNotMatch(receipt, /data-action="edit-response"|data-form="respond"/);
    const editing = renderDinner(meal);
    assert.equal(primaryCount(editing), 1);
    assert.match(editing, /data-form="respond"/);
    assert.doesNotMatch(editing, /data-action="dinner-next"/);
  }
});

test('organizer own availability and Save plan are secondary; sharing has no duplicate', () => {
  const vote = { times: [first], restaurants: ['Cedar'] };
  for (const responses of [[], [{ name: 'Ari', vote }]]) {
    const html = renderDinner(baseMeal({ organizer: true, responses, hasOtherResponses: responses.length > 0 }));
    assert.equal(primaryCount(html), 1, 'Also holds with organizer details expanded');
    assert.match(html, /<button type="submit">Save availability/);
    assert.match(html, /<button type="submit">Save plan/);
    assert.doesNotMatch(html, /sticky-actions/);
    assert.equal((html.match(/data-action="share">Share invitation/g)||[]).length,1);
    assert.equal((html.match(/data-action="cancel-dinner">Cancel date/g)||[]).length,1);
    assert.doesNotMatch(html, /data-action="copy-invite"|>WhatsApp<|Preview message/);
  }
  const cancelled = renderDinner(baseMeal({ organizer: true, cancelled: true }));
  assert.equal(primaryCount(cancelled), 0);
  assert.doesNotMatch(cancelled, /data-form="respond"|data-action="share"/);
});

test('post-render guard retains only the primary that owns the next step', () => {
  const button = () => ({ primary: true, classList: { remove(name) { assert.equal(name, 'primary'); this.owner.primary = false; } } });
  for (const responseOpen of [true, false]) {
    const top = button(), submit = button(), extra = button();
    for (const node of [top, submit, extra]) node.classList.owner = node;
    const detail = { querySelector: selector => selector.includes('guest-response') ? responseOpen ? submit : null : top,
      querySelectorAll: () => [top, submit, extra] };
    const context = vm.createContext({ panel: { querySelector: () => detail } });
    vm.runInContext(section(planner, 'function guardDinnerPrimaryAction(', '\nfunction mealDetails('), context);
    context.guardDinnerPrimaryAction({ nextAction: { id: 'respond' } });
    assert.equal(top.primary, !responseOpen);
    assert.equal(submit.primary, responseOpen);
    assert.equal(extra.primary, false);
  }
});

test('wizard keeps each original step structure and marks the current named step', () => {
  for (const [flow, expected] of [['restaurant', ['Where', 'When', 'Who', 'Review']],
    ['date', ['Where & when', 'Place', 'Who', 'Review']], ['undecided', ['Where & when', 'Who', 'Review']]]) {
    let html, steps;
    const progress = {}, next = {}, create = {};
    const form = { querySelectorAll: selector => selector === '[data-step]' ? steps : [],
      querySelector: selector => ({ '[data-step-progress]': progress, '[data-action=plan-next]': next, '[data-create-plan]': create })[selector] };
    const context = vm.createContext({ escape, wizardStep: 0, activeWish: null, activeMeal: null, state: { people: [] },
      panel: { querySelector: () => form }, durations: [90], durationLabel: () => '90 minutes',
      EnkaiTime: { guessZone: () => '' }, timeZoneSelector: () => '<select name="timeZone"></select>',
      timeInput: () => '<input name="time">', restaurantPicker: () => '<textarea name="restaurants"></textarea>',
      readPlanDraft: () => null, updateTimeInputs() {}, updateSelectedRestaurants() {}, persistOpenDraft() {},
      socialPickerSlot: () => '', mountSocialPicker() {},
      show(_, body) { html = body; steps = [...body.matchAll(/data-step-name="([^"]+)"/g)].map(match => ({ dataset: { stepName: match[1] } })); },
    });
    vm.runInContext(fs.readFileSync('planner-private.js','utf8'), context);
    vm.runInContext(section(mobile, 'function wizardGuests(', '\nfunction validatePlanStep('), context);
    context.openPlan(null, flow);
    assert.deepEqual(steps.map(step => step.dataset.stepName), expected);
    const firstSection = html.split('</section>')[0];
    assert.match(firstSection, /name="location"/);
    assert.match(firstSection, flow === 'restaurant' ? /name="restaurants"/ : /name="time"/);
    assert.match(progress.innerHTML, /aria-current="step"/);
    context.wizardStep = 1;
    context.renderWizard();
    assert.match(progress.innerHTML, new RegExp('aria-current="step">' + escape(expected[1])));
    assert.equal((progress.innerHTML.match(/aria-current=/g) || []).length, 1);
  }
});

test('the wizard projects new and resumed default titles for Who and Review while preserving submitted titles', () => {
  const title = {value:''}, time = {value:'2026-12-16T15:30:00Z'}, summary = {};
  const steps = ['Who','Review'].map(stepName=>({dataset:{stepName}}));
  const fields = {'[name=title]':title, '[data-plan-summary]':summary};
  const form = {
    values:{timeZone:'America/Los_Angeles', dateMode:'fixed', restaurants:'Cedar'},
    querySelector: selector => fields[selector] || {},
    querySelectorAll: selector => selector === '[data-step]' ? steps : [time],
  };
  class FormValues extends URLSearchParams {
    constructor(wizard) {
      super({...wizard.values, title:title.value});
      wizard.onformdata?.({formData:this});
    }
  }
  const context = vm.createContext({
    panel:{querySelector:()=>form}, wizardStep:0, FormData:FormValues, escape,
    EnkaiMealName:require('../meal-name.js'), EnkaiTime:{format:value=>value},
    readDestinationTime:input=>input.value, durationLabel:()=>'', zoneName:value=>value,
    planTargetNames:()=>[], persistOpenDraft() {},
  });
  vm.runInContext(section(mobile, 'function renderWizard(', '\nfunction validatePlanStep('), context);
  for (const [original, mode, display] of [
    ['Date with friends', 'fixed', 'Breakfast with friends'],
    ['Dinner at Cedar', 'fixed', 'Breakfast at Cedar'],
    ['Dinner with friends', 'poll', 'Date with friends'],
    ['Book club dinner', 'fixed', 'Book club dinner'],
  ]) {
    form.onformdata = null;
    form.values.dateMode = mode;
    title.value = original;
    context.wizardStep = 0;
    context.renderWizard();
    assert.equal(title.value, display);
    assert.equal(new FormValues(form).get('title'), original);
    context.wizardStep = 1;
    context.renderWizard();
    assert.ok(summary.innerHTML.startsWith('<h3>' + display + '</h3>'));
    assert.equal(new FormValues(form).get('title'), original);
    title.value = 'A new name';
    context.renderWizard();
    assert.equal(new FormValues(form).get('title'), 'A new name');
    assert.ok(summary.innerHTML.startsWith('<h3>A new name</h3>'));
  }
});

test('city and restaurant-city autofill respect manual time zones until the select is cleared', () => {
  let onChange;
  const city = { value: 'Toronto' }, setting = {};
  const zone = { value: '', dataset: {}, options: [{ value: 'America/Toronto' }, { value: 'Asia/Tokyo' }],
    closest: () => setting, matches: selector => selector === '[name=timeZone]' };
  const form = { querySelector: selector => selector === '[name=location]' ? city : zone };
  zone.form = form;
  const context = vm.createContext({ panel: { addEventListener: (_, callback) => { onChange = callback; } },
    EnkaiTime: { guessZone: city => city === 'Toronto' ? 'America/Toronto' : '' },
    updateTimeInputs() {}, persistOpenDraft() {}, zoneName: value => value,
  });
  vm.runInContext(section(planner, 'function autofillTimeZone(', '\nfunction updateTimeInputs('), context);
  vm.runInContext(section(planner, "panel.addEventListener('change',event=>{", "\ndocument.addEventListener('click'"), context);
  context.autofillTimeZone(form);
  assert.equal(zone.value, 'America/Toronto');
  zone.value = 'Asia/Tokyo';
  onChange({ target: zone });
  assert.equal(zone.dataset.manual, 'true');
  for (const value of ['Unknown city', 'Toronto']) {
    city.value = value;
    context.autofillTimeZone(form);
    assert.equal(zone.value, 'Asia/Tokyo');
  }
  zone.value = '';
  onChange({ target: zone });
  assert.equal(zone.dataset.manual, 'false');
  context.autofillTimeZone(form);
  assert.equal(zone.value, 'America/Toronto');
});

test('only the saving trigger gets a busy label; other submits disable and all restore on failure or success', async () => {
  const button = text => ({ textContent: text, disabled: false, attrs: {},
    getAttribute(name) { return this.attrs[name] ?? null; }, setAttribute(name, value) { this.attrs[name] = value; },
    removeAttribute(name) { delete this.attrs[name]; } });
  for (const fail of [false, true]) {
    const trigger = button('Save availability'), other = button('Save plan'), disabled = button('Unavailable');
    disabled.disabled = true;
    let resolve, reject;
    const pending = new Promise((ok, error) => { resolve = ok; reject = error; });
    const context = vm.createContext({ requestInFlight: false, activeMeal: {}, finalPlan,
      panel: { open: false, querySelectorAll: () => [trigger, other, disabled] }, api: () => pending,
      setMealAddress() {}, sessionStorage: { removeItem() {} }, responseDraftKey: 'response',
      responseReceipt: '', refresh: async () => {}, message() {}, credential: 'token',
    });
    vm.runInContext(section(planner, 'async function syncMeal(', '\nfunction inviteUrl('), context);
    const saving = context.syncMeal('respond', { id: 'dinner' }, [], trigger);
    assert.equal(trigger.textContent, 'Saving availability…');
    assert.equal(trigger.getAttribute('aria-busy'), 'true');
    assert.equal(other.textContent, 'Save plan');
    assert.equal(other.getAttribute('aria-busy'), null);
    assert([trigger, other, disabled].every(button => button.disabled));
    if (fail) reject(Error('Offline')); else resolve({ id: 'dinner' });
    await saving;
    assert.equal(trigger.textContent, 'Save availability');
    assert.equal(trigger.getAttribute('aria-busy'), null);
    assert.equal(other.textContent, 'Save plan');
    assert.equal(trigger.disabled, false);
    assert.equal(other.disabled, false);
    assert.equal(disabled.disabled, true);
    assert.equal(context.requestInFlight, false);
  }
});
