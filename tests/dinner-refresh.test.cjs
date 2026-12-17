'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {baseMeal, first, calendar, planner, section, escape, finalPlan} = require('./helpers/dinner-render.cjs');

const settle = () => new Promise(resolve => setImmediate(resolve));
const meal = baseMeal({selectedTime:first, restaurant:'Cedar', organizer:true, calendarEnabled:true, calendarSync:{status:'sent'}});
const clearCheck = {status:'checked', options:[{time:first, conflicts:[]}]};

function harness(age = 15_000) {
  let now = 200_000, timerId = 0, renders = 0, editing = false;
  const timers = new Map(), requests = [], paints = [], events = {}, detail = {}, chip = {};
  const panel = {open:true, classList:{remove() {}}, close(){this.open = false; events.close();},
    addEventListener(type, fn) {events[type] = fn;},
    querySelector(selector) {
      if (selector === '.dinner-detail') return detail;
      if (selector === '[data-calendar-dinner]') return chip;
      if (selector.includes('details[open]')) return editing;
      return null;
    }, querySelectorAll:() => []};
  const h = vm.createContext({Date:{now:() => now}, URLSearchParams, location:{search:''}, microsoftResponseFrame:false,
    setTimeout(fn, delay) {const id = ++timerId; timers.set(id, {fn, at:now + delay}); return id;},
    clearTimeout:id => timers.delete(id),
    document:{hidden:false, querySelectorAll:() => [], addEventListener:(event, fn) => {events[event] = fn;}},
    window:{addEventListener() {}}, panel, root:{querySelector:() => null}, activeMeal:meal,
    credential:'A', provider:'google', state:{meals:[meal]}, requestInFlight:false,
    endpoint:'/meal-planner', lastMealRefresh:now - age, escape, finalPlan, hasConflict:() => false,
    stopRestaurantPhotos() {}, syncPinnedActionLayout() {}, clearSocialData() {}, clearAccountPlaceLists() {},
    render(){renders++;}, repaintDinnerDetail(previous, next){paints.push([previous, next]);},
    fetch(_url, options) {
      const {action} = JSON.parse(options.body);
      return new Promise(resolve => {
        const finish = data => resolve({ok:true, status:200, json:async () => data});
        requests.push({action, finish});
        if (action === 'calendar-conflicts') finish(clearCheck);
        if (action === 'calendar-refresh') finish({});
      });
    },
  });
  vm.runInContext(calendar, h);
  vm.runInContext(section(planner, 'async function api(', '\nasync function finishSignIn('), h);
  vm.runInContext(section(planner, "panel.addEventListener('close',", "\npanel.addEventListener('input',persistOpenDraft)"), h);
  vm.runInContext(section(planner, 'function clearSignedInView(', '\nfunction finishSignOut('), h);
  vm.runInContext("calendarAccount={connections:[{status:'connected'}]}", h);
  return {h, events, paints, chip, timers, requests,
    actions:() => requests.map(r => r.action), rendered:() => renders,
    setEditing(value) {editing = value;},
    open() {h.startDinnerRefresh(h.activeMeal);},
    advance(ms) {
      now += ms;
      for (const [id, task] of [...timers]) if (task.at <= now) {timers.delete(id); task.fn();}
    },
    reply(data) {requests.filter(r => r.action === 'list').at(-1).finish(data);},
    visible(value) {h.document.hidden = !value; events.visibilitychange();},
  };
}

test('detail open checks the calendar, shares the sign-in queue throttle and respects the 15-second list threshold', async () => {
  assert.match(section(planner,'function mealDetails(', '\nfunction peopleForm('), /startDinnerRefresh\(meal\)/);
  const d = harness(14_999);
  await d.h.queueCalendarRefresh();
  d.open();
  await settle();
  assert.deepEqual(d.actions(), ['calendar-refresh','calendar-conflicts']);
  assert.match(d.chip.innerHTML, /On your calendar · No conflicts/);
  d.h.stopDinnerRefresh();
  d.advance(1);
  d.open();
  await settle();
  assert.deepEqual(d.actions(), ['calendar-refresh','calendar-conflicts','list']);
  d.reply([meal]);
  await settle();
  d.h.stopDinnerRefresh();
  d.advance(60_000);
  d.open();
  assert.deepEqual(d.actions().slice(-3), ['list','calendar-conflicts','calendar-refresh']);
});

test('each visible 30-second tick reads only list, applies in place and waits for completion before scheduling again', async () => {
  const d = harness(0);
  d.open();
  await settle();
  d.advance(29_999);
  assert.deepEqual(d.actions(), ['calendar-conflicts','calendar-refresh']);
  d.advance(1);
  d.visible(true);
  d.advance(90_000);
  assert.deepEqual(d.actions().slice(2), ['list']);
  const updated = {...meal, calendarSync:{status:'retrying'}};
  d.reply([updated]);
  await settle();
  assert.deepEqual(d.paints, [[meal, updated]]);
  assert.equal(d.rendered(), 0);
  d.advance(30_000);
  assert.deepEqual(d.actions().slice(2), ['list','list']);
  assert.equal(d.timers.size, 0);
});

test('hiding, closing, signing out and changing sessions discard pending detail responses', async () => {
  for (const change of ['hidden','closed','signout','session']) {
    const d = harness();
    d.open();
    if (change === 'hidden') d.visible(false);
    if (change === 'closed') d.h.panel.close();
    if (change === 'signout') d.h.clearSignedInView();
    if (change === 'session') d.h.credential = 'B';
    d.reply([{...meal, title:'Stale'}]);
    await settle();
    assert.equal(d.timers.size, 0, change);
    assert.deepEqual(d.paints, [], change);
    assert.deepEqual(d.h.state.meals, [meal], change);
    d.advance(120_000);
    assert.equal(d.actions().filter(a => a === 'list').length, 1, change);
    if (change === 'hidden') {
      d.visible(true);
      assert.deepEqual(d.actions().slice(3), ['list']);
    }
  }
  const background = harness(0);
  background.open();
  await settle();
  assert.equal(background.timers.size, 1);
  background.visible(false);
  assert.equal(background.timers.size, 0);
  background.visible(true);
  assert.equal(background.actions().at(-1), 'list');
});

test('typing, an expanded plan form and pending requests defer list polling and protect edits during a read', async () => {
  const d = harness(0);
  d.open();
  await settle();
  const inFlight = d.h.api('unrelated');
  d.advance(30_000);
  assert.equal(d.actions().at(-1), 'unrelated');
  d.requests.at(-1).finish({});
  await inFlight;
  d.setEditing(true);
  d.advance(2000);
  d.setEditing(false);
  d.h.document.activeElement = {matches:() => true};
  d.advance(2000);
  assert.ok(!d.actions().includes('list'));
  d.h.document.activeElement = null;
  d.advance(2000);
  assert.equal(d.actions().at(-1), 'list');
  d.setEditing(true);
  d.reply([{...meal, title:'Never applied'}]);
  await settle();
  assert.deepEqual(d.paints, []);
});

test('the chip uses confirmed conflict and invitation state; only the disconnected chip opens settings', () => {
  const {h} = harness();
  function chip(overrides, data = clearCheck, connections = [{status:'connected'}]) {
    const plan = {...meal, ...overrides};
    Object.assign(h,{plan, data, connections});
    vm.runInContext("calendarAccount={connections}; calendarChecks.set(calendarCheckKey(plan), {session:credential,data});", h);
    return h.calendarDinnerMarkup(plan).replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/g, '');
  }
  assert.match(chip({}), /calendar-ok">On your calendar · No conflicts/);
  assert.match(chip({organizer:false, myCalendar:{status:'accepted'}}), /calendar-ok/);
  assert.match(chip({organizer:false}), /calendar-pending/);
  assert.match(chip({calendarSync:{status:'pending'}}), /Syncing…/);
  assert.match(chip({calendarSync:{}}), /calendar-warn">Calendar invitation not sent/);
  assert.match(chip({calendarSync:{status:'retrying'}}), /calendar-warn">Calendar sync delayed/);
  assert.match(chip({calendarSync:{status:'reconnect_host'}}), /calendar-warn">Host needs to reconnect/);
  assert.match(chip({}, {status:'incomplete'}), /calendar-warn">Calendar could not be checked/);
  assert.match(chip({organizer:false, myCalendar:{status:'reconnect'}}), /calendar-warn">Reconnect your calendar/);
  const conflict = chip({}, {status:'checked', options:[{time:first,conflicts:[{title:'Private event'}]}]});
  assert.match(conflict, /calendar-warn">Conflicts with 1 event/);
  assert.doesNotMatch(conflict, /button|Private event/);
  assert.match(chip({}, {status:'not_connected'}, []), /<a href="\?tab=settings" data-action="calendar-settings"[^>]*calendar-neutral">Calendar not connected/);
  assert.match(chip({calendarEnabled:false}), /calendar-ok">No conflicts/);
  assert.doesNotMatch(chip({cancelled:true}), /dinner-calendar-chip/);
});
