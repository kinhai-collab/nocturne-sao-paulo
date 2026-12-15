const {test} = require('node:test');
const assert = require('node:assert/strict');
const {baseMeal, dinnerHarness, first} = require('./helpers/dinner-render.cjs');

const confirmed = overrides => baseMeal({organizer:false, selectedTime:first, restaurant:'Cedar', status:'Booked', ...overrides});
const handle = '00000000-0000-4000-8000-000000000123';

function fixture(meal, {receipt = false, form = null} = {}) {
  const context = dinnerHarness(meal, receipt, {credential:'session', plannerProfile:{label:name=>name, person:name=>name}});
  const requests = [];
  const response = {querySelector: selector => selector === 'form' ? form : null};
  const photo = Object.freeze({outerHTML:'<figure><img src="already-loaded.webp"></figure>'});
  const edit = {open:true, innerHTML:'Draft reservation details'};
  const roster = {querySelectorAll:() => [{dataset:{profileHandle:handle, profileLabel:'Alex'}, isConnected:true, hasAttribute:()=>false}]};
  const slots = {
    '.dinner-detail-photo':photo, '.organizer-details':edit, '.dinner-roster':roster,
    '[data-dinner-response]':response, '[data-form=respond]':form, '[data-response-body]':{innerHTML:'Current form or receipt'},
    '[data-detail-action]':{}, '[data-cancellation]':{}, '[data-response-status]':{}, '.dinner-glance-when':{},
  };
  const detail = {classList:{toggle() {}}, querySelector:selector => slots[selector] || null};
  context.panel = {open:true, scrollTop:133, querySelector:selector => selector === '.dinner-detail' ? detail : null};
  context.document = {activeElement:null};
  context.api = async action => {requests.push(action); return {};};
  context.loadDinnerPhoto = () => {requests.push('dinner-photo');};
  context.syncPinnedActionLayout = () => {};
  return {context, slots, requests};
}

test('a roster change updates names without fetching a photo or uncached profile, or disturbing the open plan', async () => {
  const meal = confirmed({organizer:true}), {context, slots, requests} = fixture(meal);
  context.repaintDinnerDetail(meal, {...meal, attendanceResponses:[{name:'Alex', profileHandle:handle, attendance:'going'}]});
  await new Promise(resolve => setImmediate(resolve));
  assert.match(slots['.dinner-roster'].innerHTML, /Alex[\s\S]*Going/);
  assert.match(slots['.dinner-detail-photo'].outerHTML, /already-loaded/);
  assert.deepEqual(slots['.organizer-details'], {open:true, innerHTML:'Draft reservation details'});
  assert.equal(context.panel.scrollTop, 133);
  assert.deepEqual(requests, []);
});

test('a remote RSVP updates a receipt, while focused and edited responses retain their form', () => {
  const meal = confirmed({myVote:{attendance:'going'}});
  const remote = {...meal, myVote:{attendance:'maybe'}};
  const {context, slots} = fixture(meal, {receipt:true});
  context.repaintDinnerDetail(meal, remote);
  assert.match(slots['[data-response-body]'].innerHTML, /RSVP saved[\s\S]*Maybe/);
  for (const focused of [true,false]) {
    const form = {dataset:focused ? {} : {edited:'true'}, contains:() => focused};
    const editing = fixture(meal, {form});
    editing.context.repaintDinnerDetail(meal, remote);
    assert.equal(editing.slots['[data-response-body]'].innerHTML, 'Current form or receipt');
    assert.equal(editing.slots['[data-dinner-response]'].querySelector('form'), form);
    assert.match(editing.slots['[data-response-status]'].innerHTML, /Maybe/);
  }
});

test('a revision-only refresh keeps the poll and its open calendar conflicts in place', () => {
  const poll = baseMeal({organizer:false, version:3});
  const form = {dataset:{version:'3'}, contains:() => false};
  const {context, slots} = fixture(poll, {form});
  const body = slots['[data-response-body]'];
  Object.defineProperty(body, 'innerHTML', {set() {assert.fail('Replaced live ballot and conflict disclosures');}});
  context.repaintDinnerDetail(poll, {...poll, version:4});
  assert.equal(form.dataset.version, 4);
  form.dataset.edited = 'true';
  context.repaintDinnerDetail({...poll,version:4}, {...poll, version:5});
  assert.equal(form.dataset.version, 4, 'an unsaved draft keeps its original submission version');
});

test('a finalized poll replaces the old availability action even when the guest has a draft', () => {
  const poll = baseMeal({organizer:false, restaurant:'Cedar', version:3});
  const form = {dataset:{version:'3',edited:'true'}, contains:() => false};
  const {context, slots} = fixture(poll, {form});
  context.repaintDinnerDetail(poll, {...poll, selectedTime:first, version:4});
  assert.match(slots['[data-response-body]'].innerHTML, /class="rsvp-options".*Save RSVP/s);
  assert.doesNotMatch(slots['[data-response-body]'].innerHTML, /Save availability/);
});

test('a cancellation hides the response and share action and retains the cancellation message', () => {
  const meal = confirmed({organizer:true});
  const {context, slots} = fixture(meal);
  slots['[data-detail-action]'].dinnerAction = slots['[data-detail-action]'].innerHTML = 'Share invitation';
  context.repaintDinnerDetail(meal, {...meal, cancelled:true});
  assert.match(slots['[data-cancellation]'].innerHTML, /This dinner has been cancelled[\s\S]*Copy cancellation message/);
  assert.equal(slots['[data-dinner-response]'].hidden, true);
  assert.equal(slots['[data-detail-action]'].innerHTML, '');
  assert.equal(slots['.organizer-details'].hidden, true);
});

test('loss of host access removes every host-only projection and detaches pending diet results', async () => {
  const host=confirmed({organizer:true, guests:['Private invitee']});
  const {context,slots}=fixture(host);
  const guest={...host,organizer:false,hostRemoved:true};
  const diet={isConnected:true,innerHTML:'Private allergy',hidden:false,
    set outerHTML(value){this.isConnected=false;this.replacement=value;}};
  let finishDiet;
  context.socialRequest=()=>new Promise(resolve=>{finishDiet=resolve;});
  const pending=context.loadDinnerDiets(host,diet);
  slots['.dinner-diet']=diet;
  slots['[data-host-removed]']={};
  for (const selector of ['.connection-receipt','.organizer-details','.poll-tallies','[data-agent-card]']) {
    slots[selector]={remove(){delete slots[selector];}};
  }
  slots['.dinner-roster'].dinnerTargets=[{name:'Private target',status:'Joined'}];
  context.repaintDinnerDetail(host,guest);
  for (const selector of ['.connection-receipt','.organizer-details','.poll-tallies','[data-agent-card]']) assert.equal(slots[selector],undefined);
  assert.equal(slots['.dinner-roster'].dinnerTargets,undefined);
  assert.doesNotMatch(slots['.dinner-roster'].innerHTML,/Private invitee|Private target|Host/);
  assert.match(slots['[data-host-removed]'].innerHTML,/host has removed the app/);
  assert.match(diet.replacement,/data-own-diet/);
  finishDiet([{name:'Late private name',tags:[],note:'Late allergy'}]);
  await pending;
  assert.doesNotMatch(diet.innerHTML,/Late private name|Late allergy/);
});
