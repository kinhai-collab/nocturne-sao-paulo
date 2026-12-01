const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {section,escape,planner,baseMeal}=require('./helpers/dinner-render.cjs');
const core=fs.readFileSync('supabase/functions/_shared/time-preferences.js','utf8');
const plain=v=>JSON.parse(JSON.stringify(v));
function harness() {
  const meal=baseMeal({organizer:true,version:1}), calls=[], handlers={};
  class Clock extends Date {static now(){return Date.parse('2026-11-30T18:00:00Z');}}
  const ctx=vm.createContext({Date:Clock,Intl,URL,TextEncoder,escape,credential:'session',activeMeal:meal,state:{meals:[meal]},
    agentChecks:new Map(),requestInFlight:false,hostChoices:new Map(),FormData:class {constructor(f){this.f=f;}get(k){return this.f.values[k]||null;}has(k){return !!this.f.values[k];}},
    panel:{open:true,querySelector:()=>null,addEventListener:(n,f)=>handlers[n]=f},
    mealDateTime:t=>t,mealDetails(){},persistOpenDraft(){},message(){},updateTimeInputs(){},
    refresh:async()=>{},api:async(action,payload)=>{calls.push({action,payload});return action==='agent-check'?{agentResult:{status:'no_match',scope:payload.scope}}:{preferences:null,tries:[]};},
    window:{},durations:[60,90],durationLabel:n=>n+' min',timeInput:value=>'<input name="time" value="'+value+'">',
    split:()=>[],EnkaiDinnerState:{},
  });
  vm.runInContext(core,ctx);
  vm.runInContext(fs.readFileSync('meal-time.js','utf8')+'\nvar EnkaiTime=window.EnkaiTime;',ctx);
  vm.runInContext(fs.readFileSync('planner-private.js','utf8'),ctx);
  vm.runInContext(section(planner,'function mealPlanDetails(','\nfunction pollTallies('),ctx);
  const read=code=>vm.runInContext(code,ctx);
  return {ctx,read,meal,calls,handlers};
}

test('FT1/FT3/AC3/AC4: host thread escapes text and reasons, hides guests, limits history, disables stale approval',()=>{
  const h=harness(), t={id:'try',status:'works',proposedTime:h.meal.times[0],createdAt:'date',request:{text:'<img src=x onerror=x>'},reasons:['<script>unsafe</script>'],canApprove:true,optionsChanged:true};
  h.ctx.t=t;
  h.read('agentConversations.set(activeMeal.id,{preferences:{text:"weeknights, <script>unknown</script>"},tries:Array(22).fill(t)})');
  let html=h.ctx.agentCard(h.meal,{stage:'choosing-date'});
  assert.match(html,/Didn.t understand: &lt;script(?:>|&gt;)unknown/);
  assert.doesNotMatch(html,/<script>|<img/);
  assert.equal((html.match(/<article/g)||[]).length,20);
  assert.match(html,/Options changed since/);
  assert.match(html,/agent-history-approve[^>]*disabled/);
  assert.equal(h.ctx.agentCard({...h.meal,organizer:false},{stage:'choosing-date'}),'');
  h.read('agentConversations.get(activeMeal.id).tries=[{...t,status:"none",reasons:["MUST_NOT_RENDER"]}]');
  html=h.ctx.agentCard(h.meal,{stage:'choosing-date'});
  assert.match(html,/No time found yet/);assert.doesNotMatch(html,/Why this time|MUST_NOT_RENDER/);
});

test('AC1/AC2: actual no-match reply offers the scoped editor; generator prefills next week and waits for explicit save',async()=>{
  const h=harness();
  await h.ctx.checkAgentTime('next-week');
  assert.equal(h.calls.filter(c=>c.action==='agent-check').length,1);
  assert.match(h.ctx.agentCard(h.meal,{stage:'choosing-date'}),/You have no options next week[\s\S]*Add times for next week/);
  let created=false;
  const slot={innerHTML:'',scrollIntoView(){}}, editor={open:false,insertAdjacentHTML(){created=true;}}, outer={open:false};
  const form={dataset:{form:'manage'},values:{timeZone:'America/Toronto',status:'Unbooked'},closest:()=>outer,
    querySelector(sel){return sel==='[name=newTime]'?{closest:()=>editor}:sel==='#time-options'?(created?slot:null):sel==='[name=timeZone]'?{value:'America/Toronto'}:sel==='[data-action=add-time]'?{}:null;},
    querySelectorAll(sel){return sel==='[name=time]'?[...slot.innerHTML.matchAll(/value="([^"]+)"/g)].map(m=>({value:m[1]})):[];},
  };
  h.ctx.panel.querySelector=sel=>sel==='[data-form=manage]'?form:null;
  const before=h.calls.length;
  h.ctx.openAgentOptions('next-week');
  assert.equal(h.calls.length,before,'Opening the editor never saves');
  assert(outer.open&&editor.open);
  const walls=form.querySelectorAll('[name=time]').map(i=>i.value);
  assert.deepEqual(walls,['2026-12-07T19:00','2026-12-08T19:00','2026-12-09T19:00','2026-12-10T19:00']);
  h.ctx.readDestinationTime=i=>h.ctx.EnkaiTime.toInstant(i.value,'America/Toronto');
  let saved;h.ctx.syncMeal=(action,payload)=>{saved={action,payload};h.calls.push(saved);};
  vm.runInContext(section(planner,"panel.addEventListener('submit',event=>{",'\nasync function syncMeal('),h.ctx);
  h.handlers.submit({preventDefault(){},target:form});
  assert.equal(h.calls.at(-1).action,'manage');
  assert.equal(h.calls.at(-1).payload.details.times.length,4);
  assert.doesNotMatch(h.ctx.agentCard(h.meal,{stage:'choosing-date'}),/Guests need to answer the new times first/);
  // Use the real save path: a failed write must not claim new options exist.
  h.ctx.panel.querySelectorAll=()=>[];h.ctx.setMealAddress=()=>{};
  h.ctx.api=async()=>{throw Error('Offline');};
  vm.runInContext(section(planner,'async function syncMeal(','\nfunction inviteUrl('),h.ctx);
  await h.ctx.syncMeal(saved.action,saved.payload);
  assert.doesNotMatch(h.ctx.agentCard(h.meal,{stage:'choosing-date'}),/Guests need to answer the new times first/);
  h.ctx.api=async(action,payload)=>{h.calls.push({action,payload});return {id:h.meal.id};};
  await h.ctx.syncMeal(saved.action,saved.payload);
  assert.match(h.ctx.agentCard(h.meal,{stage:'choosing-date'}),/Guests need to answer the new times first\./);
  created=false;h.ctx.openAgentOptions('weekends');
  assert.deepEqual(form.querySelectorAll('[name=time]').map(i=>i.value),['2026-12-11T19:00','2026-12-12T19:00','2026-12-13T19:00']);
});

test('FT6: default text stays on device, prefills new dinners, and never joins shared plan details',()=>{
  const h=harness(), storage=new Map();
  h.ctx.localStorage={getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v)};
  h.ctx.socialData={groups:[],loaded:true};
  h.ctx.setPlanningPreferences(90,'Toronto','','weeknights after 7');
  assert.equal(h.ctx.planningPreferences().timePreferences,'weeknights after 7');
  assert.equal(h.calls.length,0);
  assert.match(fs.readFileSync('planner-mobile.js','utf8'),/name="defaultTimePreferences"[\s\S]*preferences.timePreferences/);
  assert.match(section(planner,'async function syncMeal(','\nfunction inviteUrl('),/delete payload.timePreferences/);
  assert(!('timePreferences' in plain(h.ctx.mealPlanDetails(h.meal))));
});

test('FT2/FT4: typing then checking saves the previewed text before running; browser core matches the edge core',async()=>{
  const h=harness();
  h.ctx.panel.querySelector=sel=>sel==='[name=timePreferences]'?{value:'weeknights after 7'}:null;
  await h.ctx.checkAgentTime();
  assert.deepEqual(h.calls.slice(0,2).map(c=>c.action),['agent-preferences-set','agent-check']);
  assert.equal(h.calls[0].payload.text,'weeknights after 7');
  assert.match(fs.readFileSync('planner.html','utf8'),/src="supabase\/functions\/_shared\/time-preferences\.js\?v=20261203"/);
  assert.match(fs.readFileSync('supabase/functions/_shared/time-preferences.ts','utf8'),/import '.\/time-preferences.js'/);
});

test('FT1/FT7: share and calendar projections never interpolate preferences or history',()=>{
  const h=harness(), sentinel='PRIVATE_TIME_PREFERENCES_ABC';
  const meal={...h.meal,selectedTime:h.meal.times[0],restaurant:'Cedar',timePreferences:sentinel,
    preferences:{text:sentinel},constraints:[sentinel],tries:[{request:{text:sentinel}}]};
  assert(!h.ctx.EnkaiTime.calendar(meal).includes(sentinel));
  const inviteContext=vm.createContext({window:{},URL,TextEncoder});
  vm.runInContext(fs.readFileSync('invitation-sharing.js','utf8'),inviteContext);
  const invites=inviteContext.window.EnkaiInvites;
  assert(!JSON.stringify([invites.title(meal),invites.text(meal),invites.message(meal,'https://offline.invalid')]).includes(sentinel));
});
