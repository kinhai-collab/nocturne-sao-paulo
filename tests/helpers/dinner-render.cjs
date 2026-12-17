const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const dinnerState = require('../../dinner-state.js');
const EnkaiMealName = require('../../meal-name.js');

// Isolated handler fixtures run as a normal top-level page. Full-page tests exercise
// onPlannerEvent and its MSAL iframe guard with the unmodified script.
const planner = fs.readFileSync('planner.js', 'utf8')
  .replace(/onPlannerEvent\((document|root|panel|window),\s*(?=['"])/g, '$1.addEventListener(');
const mobile = fs.readFileSync('planner-mobile.js', 'utf8');
const calendar = fs.readFileSync('planner-calendar.js', 'utf8');
const timeContext = { window: {EnkaiMealName}, Intl, Date };
vm.runInNewContext(fs.readFileSync('meal-time.js', 'utf8'), timeContext);
const mealDateTime = (value, meal) => {
  const time = timeContext.window.EnkaiTime;
  return time.format(value, time.validZone(meal.timeZone) ? meal.timeZone : time.guessZone(meal.location) || 'UTC');
};
const section = (source, start, end) => {
  const from = source.indexOf(start), to = source.indexOf(end, from + start.length);
  assert(from >= 0 && to > from, 'Expected source section: ' + start);
  return source.slice(from, to);
};
// Standalone screen tests use the same naming and clock adapters as planner.html.
function loadMealLabels(context) {
  context.EnkaiMealName = EnkaiMealName;
  context.EnkaiTime = timeContext.window.EnkaiTime;
  vm.runInContext(section(planner, 'const mealZone =', 'const mealDateTime ='), context);
}
const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const finalPlan = meal => Boolean(meal.selectedTime && meal.restaurant);
const first = '2026-12-05T23:00:00.000Z';
const baseMeal = overrides => ({ id: 'dinner', title: 'Dinner', location: 'Toronto', hostName: 'Chloe',
  timeZone: 'America/Toronto', times: [first], restaurants: ['Cedar'], guests: [], attending: [], responses: [],
  duration: 90, status: 'Unbooked', ...overrides });

function dinnerHarness(meal, receipt = false, options = {}) {
  const context = vm.createContext({ escape, finalPlan, EnkaiDinnerState: dinnerState, EnkaiMealName,
    credential: options.credential || '', plannerProfile: options.plannerProfile, receiptData: options.connectionReceipt || null,
    dinnerState: meal => dinnerState.derive(meal, { now: '2026-11-26T12:00:00Z' }),
    agentChecks: options.agentChecks || new Map(), hostChoices: options.hostChoices || new Map(),
    activeMeal: null, state: { meals: [meal] }, responseReceipt: receipt ? meal.id : '',
    panel: { querySelector: () => null }, show: (_, body) => { context.panel.innerHTML = body; },
    setMealAddress() {}, restoreResponseDraft() {}, startDinnerRefresh() {}, loadDinnerPhoto() {},
    EnkaiTime: timeContext.window.EnkaiTime, guideVenue: () => null, dinnerPhotoMarkup: () => '', mealDateTime, durationLabel: () => '90 minutes',
    destinationLabel: () => 'Toronto time', localTimeNote: () => '', statusPill: escape,
    venueMaps: () => '#', invitationMessage: () => 'Invitation', attendingGuests: () => [],
    isPolling: meal => !finalPlan(meal), timeZoneSelector: () => '', restaurantPicker: () => '', timeInput: () => '',
    attendanceLabels: { going: 'Going', maybe: 'Maybe', declined: 'Can’t make it' }, statuses: ['Unbooked'],
    availabilitySaved: vote => Boolean(vote && (Array.isArray(vote.times) || Array.isArray(vote.restaurants))),
    calendarAccount: null, calendarChecks: new Map(), connectedCalendars: () => [], hasConflict: () => false,
    calendarOnboardingMarkup: () => '',
  });
  vm.runInContext(section(planner, 'const mealZone =', '\nfunction save('), context);
  vm.runInContext(fs.readFileSync('planner-private.js','utf8'), context);
  context.localStorage={getItem:key=>options.storage?.get(key)||null,setItem:(key,value)=>options.storage?.set(key,value)};
  vm.runInContext(fs.readFileSync('planner-social.js', 'utf8')+'\nconnectionReceipt=receiptData;', context);
  vm.runInContext(section(mobile, 'function noneChoice(', '\nfunction wizardGuests('), context);
  vm.runInContext(section(calendar, 'function calendarPollChoices(', '\nfunction paintCalendarChecks('), context);
  vm.runInContext(section(planner, 'function mealPlanDetails(', '\nfunction peopleForm('), context);
  return context;
}
function renderDinner(meal, receipt, options) {
  const context = dinnerHarness(meal, receipt, options);
  context.mealDetails(meal);
  return context.panel.innerHTML;
}
function dashboardHarness(meals = [], options = {}) {
  const now = Date.parse(options.now || '2026-12-03T12:00:00Z');
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const derive = meal => dinnerState.derive(meal, { now });
  const context = vm.createContext({ Date: FixedDate, Intl, URL, escape, finalPlan, EnkaiMealName,
    maps: (name, area) => 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent([name, area].filter(Boolean).join(' ')),
    EnkaiTime: timeContext.window.EnkaiTime, dinnerState: derive,
    isPolling: meal => ['choosing-date','choosing-restaurant'].includes(derive(meal).stage),
    statusPill: text => `<span class="pill">${escape(text)}</span>`,
    guideVenue: options.guideVenue || (() => null),
    state: { meals }, credential: options.credential ?? 'session',
    socialData: { invitations: options.invitations || [] }, socialPersonLabel: escape,
    calendarOnboardingMarkup: () => '', invitationsMarkup: () => '',
    panel: {open:false}, root: { innerHTML: '', querySelector: () => null }, document: { addEventListener() {}, querySelector: () => ({}), querySelectorAll: () => [] },
    restoringSignIn: false, invite: null, view: options.view || 'dashboard',
    readPlanDraft: () => options.draft || null, syncPinnedActionLayout() {}, writePlannerRoute() {},
    privateImportMarkup: () => '', discoverView: () => '<p>Discover</p>',
  });
  vm.runInContext(section(planner, 'const mealZone =', '\nfunction save('), context);
  vm.runInContext(section(mobile, 'function venueImage(', '\nfunction setMealAddress('), context);
  vm.runInContext(section(planner, 'function card(', '\nfunction wishlist('), context);
  vm.runInContext(section(planner, 'function render(', '\nfunction timeZoneSelector('), context);
  return context;
}
module.exports = { renderDinner, dinnerHarness, dashboardHarness, baseMeal, first, section, escape, finalPlan, mealDateTime, loadMealLabels, planner, mobile, calendar };
