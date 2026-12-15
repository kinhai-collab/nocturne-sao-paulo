const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {renderDinner,baseMeal,escape,section,planner}=require('./helpers/dinner-render.cjs');
const social=fs.readFileSync('planner-social.js','utf8');
const plain=value=>JSON.parse(JSON.stringify(value));
function harness(rows=[]) {
  const calls=[],status={textContent:''},toggle={checked:true,addEventListener(){}};
  const including={hidden:false};
  const container={innerHTML:'',isConnected:true,hidden:true,
    querySelector:selector=>selector==='[data-consider-diets]'?toggle:selector==='[data-diet-including]'?including:status};
  const context=vm.createContext({credential:'session-A',escape,
    document:{querySelectorAll:()=>[container]},
    FormData:class {constructor(form){this.values=form.values;}get(key){return this.values.find(([k])=>k===key)?.[1]||'';}getAll(key){return this.values.filter(([k])=>k===key).map(([,v])=>v);}},
    api:async(action,payload)=>{calls.push({action,payload:plain(payload)});return action==='dinner-diets'?rows:action==='diet-get'?{diet:null}:action==='diet-save'?{diet:{tags:payload.tags,note:payload.note}}:{ok:true};},
  });
  vm.runInContext(social,context);
  const form={dataset:{},values:[['dietTag','vegan'],['dietTag','nut-allergy'],['dietNote','DIET_PRIVATE_NOTE']],
    closest:()=>container,querySelector:()=>status,querySelectorAll:()=>[]};
  return {context,calls,container,form,status,toggle};
}
test('DI1 notice precedes explicit consent; read/edit never saves; save and removal are account-only',async()=>{
  const h=harness();
  await h.context.loadOwnDiet(h.container);
  assert.deepEqual(h.calls,[{action:'diet-get',payload:{}}]);
  const notice="Your host will see this, with your name, for dinners you're on. Other guests won't.";
  assert(h.container.innerHTML.indexOf(notice)<h.container.innerHTML.indexOf('Save and share with my hosts'));
  assert.match(h.container.innerHTML,/maxlength="200"/);
  assert.equal((h.container.innerHTML.match(/name="dietTag"/g)||[]).length,9);
  await h.context.saveOwnDiet(h.form);
  assert.deepEqual(h.calls.at(-1),{action:'diet-save',payload:{tags:['vegan','nut-allergy'],note:'DIET_PRIVATE_NOTE',consentVersion:1}});
  assert.match(h.container.innerHTML,/Remove my diet/);
  await h.context.saveOwnDiet(h.form,true);
  assert.deepEqual(h.calls.at(-1),{action:'diet-remove',payload:{}});
  assert.doesNotMatch(h.container.innerHTML,/Remove my diet|DIET_PRIVATE_NOTE| checked/);
  assert.doesNotMatch(social,/localStorage|sessionStorage/);
});
test('DI1 late responses after sign-out cannot paint a shared device',async()=>{
  const h=harness();let finish;
  h.context.api=()=>new Promise(resolve=>{finish=resolve;});
  const pending=h.context.loadOwnDiet(h.container);
  h.context.clearSocialData();h.context.credential='';
  finish({diet:{tags:['vegan'],note:'DIET_PRIVATE_NOTE'}});
  await pending;
  assert.doesNotMatch(h.container.innerHTML,/DIET_PRIVATE_NOTE|vegan/);
});
test('Settings shows the saved diet and preserves later edits across asynchronous saves and reads', async () => {
  const {context, container, form, status} = harness();
  const pending = new Map();
  context.api = (action, payload) => new Promise(resolve => pending.set(action, {payload, resolve}));
  let summary = 'Tap to view';
  context.setSettingsSummary = (card, text) => {
    assert.equal(card, container);
    summary = text;
  };
  container.hasAttribute = name => name === 'data-settings-diet';
  let mountedForm = null;
  container.querySelector = selector => selector === '[data-form="diet-save"]' ? mountedForm : status;

  const loading = context.loadOwnDiet(container);
  assert.equal(summary, 'Tap to view');
  pending.get('diet-get').resolve({diet: {tags:['vegan'], note:'Original'}});
  await loading;
  assert.equal(summary, 'Vegan');
  const firstForm = container.innerHTML;
  assert.match(firstForm, /data-form="diet-save"/);
  assert.doesNotMatch(firstForm, /<h3/);

  mountedForm = form;
  const box = {value:'nut-allergy', checked:true, defaultChecked:false};
  const note = {value:'First edit', defaultValue:'Original'};
  form.elements = {dietNote:note};
  form.querySelectorAll = selector => selector === '[name="dietTag"]' ? [box] : [];
  form.querySelector = selector => selector === '[data-action="diet-remove"]' ? {} : status;
  form.values = [['dietTag','nut-allergy'], ['dietNote',note.value]];
  const oldRead = context.loadOwnDiet(container);
  const saving = context.saveOwnDiet(form);
  assert.equal(pending.get('diet-save').payload.note, 'First edit');
  box.checked = false;
  note.value = 'Still typing';
  pending.get('diet-save').resolve({diet: {tags:['nut-allergy'], note:'First edit'}});
  await saving;
  pending.get('diet-get').resolve({diet: null});
  await oldRead;
  assert.equal(summary, 'Nut allergy');
  assert.equal(box.checked, false);
  assert.equal(box.defaultChecked, true);
  assert.equal(note.value, 'Still typing');
  assert.equal(note.defaultValue, 'First edit');

  const refresh = context.loadOwnDiet(container);
  pending.get('diet-get').resolve({diet: {tags:[], note:'Saved from the dinner page'}});
  await refresh;
  assert.equal(summary, 'Diet note saved');
  assert.equal(note.value, 'Still typing');
  assert.equal(note.defaultValue, 'Saved from the dinner page');
  assert.equal(container.innerHTML, firstForm, 'The same form stays mounted throughout');
});
test('DI2/DI3 only host view loads named diets; empty results add no roster hints',async()=>{
  const rows=[{name:'Guest <name>',tags:['vegan','nut-allergy'],note:'Confirm <directly>'}];
  const h=harness(rows);
  await h.context.loadDinnerDiets({id:'dinner',organizer:false},h.container);
  assert.equal(h.calls.length,0);
  await h.context.loadDinnerDiets({id:'dinner',organizer:true},h.container);
  assert.match(h.container.innerHTML,/Diets/);
  assert.match(h.container.innerHTML,/Guest &lt;name>/);
  assert.match(h.container.innerHTML,/Nut allergy/);
  assert.match(h.container.innerHTML,/Confirm allergies directly with the restaurant\./);
  assert.doesNotMatch(h.container.innerHTML,/\d+ of \d+|hasn't|not shared|count/i);
  const empty=harness([]);
  await empty.context.loadDinnerDiets({id:'dinner',organizer:true},empty.container);
  assert.equal(empty.container.innerHTML,'');assert.equal(empty.container.hidden,true);
  assert.match(renderDinner(baseMeal({organizer:false})),/data-own-diet/);
  assert.doesNotMatch(renderDinner(baseMeal({organizer:false})),/data-dinner-diets/);
  assert.doesNotMatch(renderDinner(baseMeal({organizer:true})),/data-own-diet/);
  assert.match(section(planner,'function settings()','\nfunction render()'),/dietCardMarkup/);
});
test('DI5 host search starts ON, filters all private fields and supports OFF and empty/guest cases',async()=>{
  const rows=[{name:'DIET_PRIVATE_NAME',tags:['vegan','nut-allergy','shellfish-allergy','halal'],note:'DIET_PRIVATE_NOTE'}];
  const h=harness(rows);
  h.context.mountDietSearch(h.container,{id:'dinner',organizer:true});
  const form={querySelector:()=>h.container};
  // Even an immediate Search waits for the host lookup.
  assert.deepEqual(plain(await h.context.dietSearchPayload(form)),{dietTerms:['vegan','halal']});
  assert.match(h.container.innerHTML,/Consider guests' diets/);
  assert.match(h.container.innerHTML,/data-consider-diets checked/);
  assert.match(h.container.innerHTML,/Including: vegan, halal/);
  assert.doesNotMatch(h.container.innerHTML,/DIET_PRIVATE|allergy/);
  h.toggle.checked=false;
  assert.deepEqual(plain(await h.context.dietSearchPayload(form)),{});
  for(const [profiles,organizer] of [[[],true],[rows,false]]) {
    const empty=harness(profiles);
    empty.context.mountDietSearch(empty.container,{id:'dinner',organizer});
    await empty.container.dietReady;
    assert.equal(empty.container.innerHTML,'');
    if(!organizer)assert.equal(empty.calls.length,0);
  }
  const allergy=harness([{name:'Private',tags:['nut-allergy'],note:'Private'}]);
  allergy.context.mountDietSearch(allergy.container,{id:'dinner',organizer:true});
  assert.deepEqual(plain(await allergy.context.dietSearchPayload({querySelector:()=>allergy.container})),{});
  assert.match(allergy.container.innerHTML,/Consider guests' diets/);
});
test('DI7 profile writes have no preview, notification, scheduling or calendar hooks',()=>{
  const migration=fs.readFileSync('supabase/migrations/20261201100002_diet_profiles.sql','utf8');
  assert.doesNotMatch(migration,/insert into public\.[^\s]*(?:notification|agent|calendar)|meal_calendar_enqueue|meal_agent_invalidate/i);
  assert.doesNotMatch(fs.readFileSync('supabase/functions/_shared/agent-check.ts','utf8'),/diet|allerg|meal_diet_profiles/i);
  const inviteContext=vm.createContext({window:{}});
  vm.runInContext(fs.readFileSync('invitation-sharing.js','utf8'),inviteContext);
  const invites=inviteContext.window.EnkaiInvites;
  const dirty=baseMeal({diet:{tags:['vegan'],note:'DIET_PRIVATE_NOTE'},diets:[{name:'DIET_PRIVATE_NAME',tags:['nut-allergy']}]});
  assert.doesNotMatch(JSON.stringify(invites.message(dirty,'https://example.invalid/invite')),/DIET_PRIVATE|vegan|allergy/);
});
