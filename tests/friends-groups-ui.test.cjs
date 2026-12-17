const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { loadMealLabels, section, escape, planner, mobile, baseMeal, renderDinner } = require('./helpers/dinner-render.cjs');
const social = fs.readFileSync('planner-social.js','utf8');
const id = n => String(n).padStart(8,'0')+'-1111-4111-8111-111111111111';
const people = Array.from({length:13},(_,i)=>({id:id(i+1),name:'Friend '+String(i+1).padStart(2,'0'),
  account:'PRIVATE_ACCOUNT',times:['PRIVATE_TIME'],ballot:{answers:[true]},calendar:'PRIVATE_CALENDAR',joinedCount:987}));
const groups = [{id:id(80),title:'Private book club',version:3,members:people.slice(0,3),account:'PRIVATE_ACCOUNT'}];
const privateFields = /PRIVATE_ACCOUNT|PRIVATE_TIME|PRIVATE_CALENDAR|987|answers|ballot|joinedCount/;
const plain = value => JSON.parse(JSON.stringify(value));
class FormValues {
  constructor(form) { this.values=form.values || []; }
  get(name) { return this.values.find(([key])=>key===name)?.[1] ?? null; }
  getAll(name) { return this.values.filter(([key])=>key===name).map(([,value])=>value); }
  has(name) { return this.values.some(([key])=>key===name); }
  entries() { return this.values[Symbol.iterator](); }
}
function harness(responses = {}) {
  const calls=[], screens=[], messages=[], handlers={}, storage=new Map();
  const picker={innerHTML:'',isConnected:true,querySelector:()=>null};
  const panel={open:true,innerHTML:'',querySelector:selector=>selector==='[data-social-picker]'?picker:null,
    querySelectorAll:()=>[],addEventListener:(name,fn)=>{handlers[name]=fn;},close(){this.open=false;}};
  const context=vm.createContext({ escape, URL, URLSearchParams, Date, Intl, FormData:FormValues,
    credential:'session-A',provider:'google',state:{meals:[],people:['Local only'],wishes:[],busy:[]},
    panel,root:{innerHTML:'',querySelector:()=>null,querySelectorAll:()=>[]},requestInFlight:false,invite:null,invitationPreview:null,inviteError:'',
    pendingMealId:null,activeMeal:null,guideBooking:null,view:'dashboard',lastMealRefresh:0,
    location:{href:'https://synthetic.invalid/planner.html',hash:''},history:{pushState(){},replaceState(){}},
    show(title,html){screens.push({title,html});panel.innerHTML=html;panel.open=true;},
    message:text=>messages.push(text),render(){},persistOpenDraft(){},loadDinnerPhoto(){},startNotifications(){},syncGuideSaves(){},
    dinnerPhotoMarkup:()=>'',setMealAddress(value){context.pendingMealId=value;},
    mealDetails(meal){screens.push({meal});context.activeMeal=meal;},calendarOnboardingMarkup:()=>'',
    api:async(action,payload={})=>{
      calls.push({action,payload:plain(payload)});
      if(action in responses) {
        const result=responses[action];
        return typeof result==='function'?await result(payload):result;
      }
      return ({'lists-get':{account:'test-account',lists:[]},'connections-list':people,'groups-list':groups,'blocks-list':[],'suggestions-list':[],'suggestions-status':{optedOut:false},list:[],preview:baseMeal()})[action] || {ok:true};
    },
    sessionStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)},
    planDraftKey:'draft',responseDraftKey:'response',responseReceipt:'',
    hostChoices:new Map(),agentChecks:new Map(),calendarChecks:new Map(),
    finalPlan:meal=>Boolean(meal.selectedTime&&meal.restaurant),
    attendanceLabels:{declined:'Can’t make it'},
  });
  loadMealLabels(context);
  vm.runInContext(fs.readFileSync('planner-private.js','utf8'),context);
  vm.runInContext(social,context);
  vm.runInContext(section(mobile,'function invitationLanding(','\nfunction discoverView('),context);
  vm.runInContext(section(planner,'async function refresh(','\nasync function refreshOnReturn('),context);
  vm.runInContext(section(planner,'async function syncMeal(','\nfunction inviteUrl('),context);
  return {context,calls,screens,messages,handlers,storage,picker,panel,
    read:expression=>vm.runInContext(expression,context)};
}
function createForm(h) {
  const form={dataset:{form:'new',flow:'date'},classList:{contains:()=>false},
    values:[['title','My plan'],['location','Toronto'],['timeZone','America/Toronto'],['duration','90'],
      ['restaurants','Cedar'],['contacts','Local only'],['guests','Manual guest']],
    querySelector:selector=>selector==='[data-social-picker]'?h.picker:null,
    querySelectorAll:selector=>selector==='[name=time]'?[{value:'2099-12-01'}]:[]};
  Object.assign(h.context,{wizardStep:0,statuses:['Unbooked'],readDestinationTime:()=> '2099-12-01T23:00:00.000Z',
    split:value=>value.split(',').map(v=>v.trim()).filter(Boolean),save(){}});
  vm.runInContext(section(planner,"panel.addEventListener('submit',event=>{",'\nasync function syncMeal('),h.context);
  return form;
}

test('profile badges resolve invite and connection handles, never typed names, and ignore stale reads', async () => {
  const connection = id(7), inviteCode = id(8), name = 'Same Name';
  let finish;
  const profile = {name, initials:'SN', color:'#445566', url:'https://images.invalid/face', bio:'I like ramen.'};
  const h = harness({'profile-invite-handles':{handles:{[inviteCode]:connection}},
    'profile-list':() => new Promise(resolve=>{finish=()=>resolve({profiles:{[connection]:profile}});})});
  h.context.document = {addEventListener(){}};
  vm.runInContext(fs.readFileSync('planner-profile.js','utf8'),h.context);
  const markup = h.context.socialPersonLabel(name,connection,{showBio:true});
  assert.match(markup,/data-profile-handle=.*data-include-bio/);
  assert.doesNotMatch(h.context.socialPersonLabel(name),/data-profile-handle|data-profile-invite/);
  h.context.credential='';
  assert.doesNotMatch(h.context.socialPersonLabel(name,null,{inviteCode}),/data-profile-invite/);
  h.context.credential='session-A';
  const slots = [
    {dataset:{profileHandle:connection,profileLabel:name},isConnected:true,hasAttribute:()=>true},
    {dataset:{profileInvite:inviteCode,profileLabel:name},isConnected:true,hasAttribute:()=>false},
  ];
  const container = {querySelectorAll:()=>slots};
  const pending = h.context.loadSocialProfiles(container);
  await new Promise(setImmediate);
  assert.deepEqual(h.calls,[{action:'profile-invite-handles',payload:{invites:[inviteCode]}},
    {action:'profile-list',payload:{connectionIds:[connection]}}]);
  finish(); await pending;
  assert.match(slots[0].innerHTML,/width="36" height="36" alt="Profile photo of Same Name"/);
  assert.match(slots[0].innerHTML,/I like ramen/);
  assert.match(slots[1].innerHTML,/images\.invalid/);
  assert.doesNotMatch(slots[1].innerHTML,/I like ramen/);
  h.context.clearSocialData();
  const stale = h.context.loadSocialProfiles(container);
  await new Promise(setImmediate);
  slots[0].innerHTML = 'Signed out';
  h.context.credential='session-B';
  finish(); await stale;
  assert.equal(slots[0].innerHTML,'Signed out');
});

test('overlapping profile renders share requests and read self alongside the invite-to-profile lookup', async () => {
  const invite = id(21), connection = id(22), additional = id(23);
  let sendSelf, sendHandles;
  const h = harness({
    'profile-get': () => new Promise(resolve => { sendSelf = resolve; }),
    'profile-invite-handles': () => new Promise(resolve => { sendHandles = resolve; }),
    'profile-list': ({connectionIds}) => ({profiles: Object.fromEntries(connectionIds.map(key => [key, {name:key}]))}),
  });
  h.context.plannerProfile = {person: (label, profile) => profile?.name || label};
  const slot = dataset => ({dataset, isConnected:true, hasAttribute:() => false});
  const containers = Array.from({length:2}, () => {
    const slots = [slot({profileHandle:'self'}), slot({profileInvite:invite})];
    return {slots, querySelectorAll:() => slots};
  });
  const renders = containers.map(container => h.context.loadSocialProfiles(container));
  assert.deepEqual(h.calls.map(call => call.action).sort(), ['profile-get','profile-invite-handles']);
  sendHandles({handles:{[invite]:connection}});
  await new Promise(setImmediate);
  assert.deepEqual(h.calls.slice(2), [{action:'profile-list',payload:{connectionIds:[connection]}}]);
  sendSelf({profile:{name:'My profile'}});
  await Promise.all(renders);
  for (const {slots} of containers) assert.deepEqual(slots.map(slot => slot.innerHTML), ['My profile',connection]);

  const more = [slot({profileInvite:invite}), slot({profileHandle:connection}), slot({profileHandle:additional})];
  await h.context.loadSocialProfiles({querySelectorAll:() => more});
  assert.deepEqual(h.calls.slice(3), [{action:'profile-list',payload:{connectionIds:[additional]}}]);
  assert.deepEqual(more.map(slot => slot.innerHTML), [connection,connection,additional]);
});

test('profile handles and signed photos expire at 120 seconds and are discarded on sign-out and account switch', async () => {
  const invite = id(31), connection = id(32);
  let now = 0, revision = 0;
  const h = harness({
    'profile-invite-handles': {handles:{[invite]:connection}},
    'profile-list': () => ({profiles:{[connection]:{url:'photo-'+revision}}}),
    'profile-get': () => ({profile:{url:'self-'+revision}}),
  });
  h.context.Date = class extends Date { static now() { return now; } };
  h.context.plannerProfile = {person: (_, profile) => profile?.url, clear() {}};
  async function renderProfiles() {
    const slots = [{profileHandle:'self'}, {profileInvite:invite}].map(dataset =>
      ({dataset, isConnected:true, hasAttribute:() => false}));
    await h.context.loadSocialProfiles({querySelectorAll:() => slots});
    return slots.map(slot => slot.innerHTML);
  }
  assert.deepEqual(await renderProfiles(), ['self-0','photo-0']);
  revision++;
  now = 119_999;
  assert.deepEqual(await renderProfiles(), ['self-0','photo-0']);
  assert.equal(h.calls.length, 3);
  now++;
  assert.deepEqual(await renderProfiles(), ['self-1','photo-1']);
  assert.equal(h.calls.length, 6);

  Object.assign(h.context, {savedSession:() => null, forgetSession(){}, window:{}, microsoftClient:null});
  vm.runInContext(section(planner, 'async function signOut(', '\nconst rememberSelected'), h.context);
  await h.context.signOut();
  revision++;
  h.context.credential = 'session-A';
  assert.deepEqual(await renderProfiles(), ['self-2','photo-2']);
  assert.equal(h.calls.length, 9);
  revision++;
  h.context.credential = 'session-B';
  assert.deepEqual(await renderProfiles(), ['self-3','photo-3']);
  assert.equal(h.calls.length, 12);
});

test('Settings offers Friends & groups, with accurate separate device names', () => {
  const h=harness();
  h.context.document={body:{dataset:{plannerTheme:'supper-club'}}};
  h.context.calendarSettingsMarkup=()=>'';
  h.context.calendarSettingsSummary=()=>'Not connected';
  vm.runInContext(section(planner,'const settingsSectionsKey =','\nfunction showDeleteAccount('),h.context);
  const html=h.context.settings();
  assert.match(html,/Friends & groups/);assert.doesNotMatch(html,/Saved guests/);
  assert.match(h.context.friendsGroupsMarkup(),/Names on this device[\s\S]*These names stay on this device and are not accounts/);
  vm.runInContext(section(planner,'function peopleForm(','\nfunction busyForm('),h.context);
  h.context.peopleForm();assert.match(h.screens.at(-1).html,/not accounts/);
});

test('social lists project names only, sort A–Z, and never import local names',async()=>{
  const h=harness({'connections-list':[people[2],people[0]],'blocks-list':[people[5]]});
  await h.context.openFriendsGroups();
  const html=h.screens.at(-1).html;
  assert(html.indexOf('Friend 01')<html.indexOf('Friend 03'));
  assert.doesNotMatch(html,privateFields);assert.doesNotMatch(html,/Local only/);
  assert.match(html,/Only you can see your groups. People are never told which groups they&#39;re in.|Only you can see your groups. People are never told which groups they're in./);
  assert.match(html,/When someone joins a date from your link/);
  assert.match(html,/Stop inclusion in Friend 01's saved groups/);
  assert.match(html,/They won’t be notified/);assert.match(html,/Unblocking does not restore the connection/);
  assert.doesNotMatch(JSON.stringify(h.read('socialData')),privateFields);
});

test('remove, block, inclusion controls and deletion require explicit confirmation',async()=>{
  for(const action of ['connection-remove','block','stop-inclusion','allow-inclusion','unblock','group-delete']) {
    const h=harness();await h.context.loadSocialChoices();
    await h.context.socialAction('social-'+action,action==='group-delete'?groups[0].id:people[0].id,{textContent:action});
    assert(!h.calls.some(call=>call.action===action));
    assert.match(h.screens.at(-1).html,action==='group-delete'?/never deletes connections or dates/:/They won’t be notified/);
    await h.context.socialAction('social-confirm','',{disabled:false});
    assert.equal(h.calls.filter(call=>call.action===action).length,1);
  }
});

test('member editor visibly caps at 11, disables further picks, and never drops an over-cap selection',async()=>{
  const h=harness();await h.context.mountSocialPicker(h.picker,[],false);
  h.context.selectSocialPeople(h.picker,people.slice(0,11).map(p=>p.id));
  assert.match(h.picker.innerHTML,/Up to 11 people[\s\S]*11 of 11/);
  assert.equal((h.picker.innerHTML.match(/ disabled/g)||[]).length,2);
  h.context.selectSocialPeople(h.picker,[people[11].id]);
  assert.equal(h.context.pickerIds(h.picker).length,11);
  assert.match(h.picker.innerHTML,/Remove someone before adding this selection/);
  h.context.selectSocialPeople(h.picker,[people[0].id],false);
  assert.equal((h.picker.innerHTML.match(/ disabled/g)||[]).length,0);
  const form={dataset:{form:'social-members',id:groups[0].id,version:'3'},querySelector:()=>h.picker};
  await h.context.submitSocialForm(form,{disabled:false});
  assert.equal(h.calls.find(call=>call.action==='group-set-members').payload.version,3);
  assert.equal(h.calls.find(call=>call.action==='group-set-members').payload.members.length,10);
});

test('group titles and edits use separate actions; stale reloads and selection errors name nobody',async()=>{
  const h=harness();
  await h.context.submitSocialForm({dataset:{form:'social-title',id:groups[0].id,version:'3'},values:[['title','Renamed']]},{});
  assert.deepEqual(h.calls.find(call=>call.action==='group-rename').payload,{id:groups[0].id,version:3,title:'Renamed'});
  await h.context.submitSocialForm({dataset:{form:'social-title'},values:[['title','New']]},{});
  assert.deepEqual(h.calls.find(call=>call.action==='group-create').payload,{title:'New'});
  for(const error of ['stale','selection_unavailable']) {
    const failing=harness({'group-set-members':()=>{throw Error(error);}});
    await failing.context.mountSocialPicker(failing.picker,[people[0].id],false);
    const before=failing.calls.length;
    await failing.context.submitSocialForm({dataset:{form:'social-members',id:groups[0].id,version:'3'},querySelector:()=>failing.picker},{});
    if(error==='stale')assert(failing.calls.slice(before).some(call=>call.action==='groups-list'));
    else {assert.equal(failing.messages.at(-1),"Some people can't be added right now.");assert.equal(failing.screens.length,0);}
    assert.doesNotMatch(failing.messages.join(' '),/Friend|Private book club/);
  }
});

test('Who picker deduplicates group and individual picks; create sends expanded IDs outside details',async()=>{
  const h=harness({create:{id:id(90)}});
  await h.context.mountSocialPicker(h.picker);
  h.context.selectSocialPeople(h.picker,[people[0].id]);
  await h.context.socialAction('social-pick-group',groups[0].id,{closest:()=>h.picker});
  assert.equal(h.context.pickerIds(h.picker).length,3);assert.match(h.picker.innerHTML,/3 of 11/);
  assert.deepEqual(plain(h.context.planTargetNames({querySelector:()=>h.picker})),people.slice(0,3).map(p=>p.name));
  const form=createForm(h);h.handlers.submit({target:form,preventDefault(){}});
  await new Promise(resolve=>setImmediate(resolve));
  const payload=h.calls.find(call=>call.action==='create').payload;
  assert.deepEqual(payload.targets,people.slice(0,3).map(p=>p.id));assert(!('groups' in payload));
  assert.deepEqual(payload.details.guests,['Local only','Manual guest']);
  assert.doesNotMatch(JSON.stringify(payload.details),/Friend|Private book club|targets|groups|connections/);
  const summary={}, steps=[{dataset:{stepName:'Who'}},{dataset:{stepName:'Review'}}];
  const nodes={'[data-social-picker]':h.picker,'[data-plan-summary]':summary,'[data-step-progress]':{},'[data-action=plan-next]':{},'[data-create-plan]':{}};
  form.querySelector=selector=>nodes[selector];
  const fields=form.querySelectorAll;
  form.querySelectorAll=selector=>selector==='[data-step]'?steps:fields(selector);
  h.panel.querySelector=selector=>selector==='.wizard'?form:null;
  Object.assign(h.context,{wizardStep:1,zoneName:()=> 'Toronto',durationLabel:()=> '90 minutes',EnkaiTime:{format:()=> 'Dinner date'}});
  vm.runInContext(section(mobile,'function renderWizard(','\nfunction validatePlanStep('),h.context);
  h.context.renderWizard();
  assert.match(summary.innerHTML,/Invited in Enkai: Friend 01, Friend 02, Friend 03/);
  vm.runInContext(section(mobile,'function wizardGuests(','\nfunction openPlan('),h.context);
  h.context.choices=()=>'';
  assert(h.context.wizardGuests().indexOf('From friends and groups')<h.context.wizardGuests().indexOf('Names on this device and manual guests'));
  h.context.credential='';assert.doesNotMatch(h.context.wizardGuests(),/data-social-picker/);
});

test('selection_unavailable on create preserves the entire form, selection and draft and creates no dinner',async()=>{
  const h=harness({create:()=>{throw Error('selection_unavailable');}});
  await h.context.mountSocialPicker(h.picker,[people[0].id]);
  const form=createForm(h), original=plain(form.values);h.storage.set('draft','original draft');
  h.panel.innerHTML='original form';
  h.handlers.submit({target:form,preventDefault(){}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(form.values,original);assert.equal(h.panel.innerHTML,'original form');
  assert.equal(h.storage.get('draft'),'original draft');assert.equal(h.context.pendingMealId,null);
  assert.equal(h.context.state.meals.length,0);assert.equal(h.screens.length,0);
  assert.equal(h.context.pickerIds(h.picker).length,1);
  assert.equal(h.messages.at(-1),"Some people can't be added right now.");
  assert.equal(h.calls.filter(call=>call.action==='create').length,1);
});

test('manual names still create a plan with no social payload when connections cannot load',async()=>{
  const h=harness({'connections-list':()=>{throw Error('offline');},create:{id:id(90)}});
  await h.context.mountSocialPicker(h.picker);
  const form=createForm(h);
  h.handlers.submit({target:form,preventDefault(){}});
  await new Promise(resolve=>setImmediate(resolve));
  const payload=h.calls.find(call=>call.action==='create').payload;
  assert(!('targets' in payload));assert(!('groups' in payload));
  assert.deepEqual(payload.details.guests,['Local only','Manual guest']);
});

test('failed member picker retries preserve its selection and editor mode; detached wizard nodes still hydrate',async()=>{
  let offline=true;
  const h=harness({'connections-list':()=>{if(offline)throw Error('offline');return people;}});
  await h.context.mountSocialPicker(h.picker,[people[0].id],false,[people[0]]);
  const form={dataset:{form:'social-members',id:groups[0].id,version:'3'},querySelector:()=>h.picker};
  await h.context.submitSocialForm(form,{});
  assert(!h.calls.some(call=>call.action==='group-set-members'),'Cannot save an unloaded picker');
  offline=false;h.picker.isConnected=false;
  await h.context.socialAction('social-retry-picker','',{closest:()=>h.picker});
  assert.deepEqual(plain(h.context.pickerIds(h.picker)),[people[0].id]);
  assert.match(h.picker.innerHTML,/Choose connections/);assert.match(h.picker.innerHTML,/1 of 11/);
  assert.doesNotMatch(h.picker.innerHTML,/social-pick-group/);
});

test('dashboard invitations use title without the host name and Open goes to the normal landing',async()=>{
  const h=harness({'invitations-list':[{invite:id(70),hostName:'Ana',title:'Supper',groupTitle:'PRIVATE_GROUP',otherInvitees:['PRIVATE_PEER'],...people[0]}]});
  await h.context.loadSocialInvitations();
  Object.assign(h.context,{card:()=>'<article>Joined dinner</article>',isPolling:()=>true});
  h.context.state.meals=[baseMeal()];
  vm.runInContext(section(planner,'function dashboard(','\nfunction wishlist('),h.context);
  const html=h.context.dashboard();
  assert.match(html,/<section class="meal-group invitations"><h2>Invitations[\s\S]*You're invited · Supper[\s\S]*>Open<\/button>[\s\S]*<\/section><section class="meal-group next-dinner"/);
  assert.doesNotMatch(html,/Ana/);
  assert.match(html,/Joined dinner/);assert.doesNotMatch(html,/PRIVATE_|Friend|2026|23:00|987/);
  await h.context.socialAction('social-open-invite',id(70),{});
  assert.equal(h.context.invite,id(70));assert.equal(h.calls.at(-1).action,'preview');
  assert(!h.calls.some(call=>call.action==='join'));
  h.context.clearSocialData();assert.equal(h.context.invitationsMarkup(),'');
});

test('invite hash after sign-in performs membership lookup and preview, with no join until explicit Join',async()=>{
  const h=harness({'invitation-member':{id:null},join:{id:id(90),connected:true},list:[baseMeal({id:id(90)})]});
  h.context.invite=id(70);
  Object.assign(h.context,{loadCalendarStatus:async()=>{},queueCalendarRefresh() {},calendarNotice:''});
  vm.runInContext(section(planner,'async function finishSignIn(','\nasync function getMicrosoftClient('),h.context);
  await h.context.finishSignIn();
  assert(h.calls.some(call=>call.action==='invitation-member'));
  assert(!h.calls.some(call=>call.action==='join'));
  const html=h.context.invitationLanding();
  assert.match(html,/By joining, you and Chloe become connections. Either of you can remove this any time\./);
  assert.match(html,/data-action="social-join">Join<\/button>/);
  await h.context.joinInvitation({disabled:false});
  assert.deepEqual(h.calls.find(call=>call.action==='join').payload,{invite:id(70),connect:1});
  assert.match(h.context.socialReceiptMarkup({id:id(90)}),/You and Chloe are now connections/);
});

test('signed-out invite returns after sign-in to an explicit Join, then sends connect only on tap',async()=>{
  const h=harness({'invitation-member':{id:null},join:{id:id(90),connected:true},list:[baseMeal({id:id(90)})]});
  h.context.credential='';
  await h.context.openInvitation(id(70));
  assert.match(h.context.invitationLanding(),/data-action="choose-signin">Sign in to join<\/button>/);
  assert.match(h.context.invitationLanding(),/By joining, you and Chloe become connections/);
  assert.deepEqual(h.calls,[{action:'preview',payload:{invite:id(70)}}]);
  let click;
  h.context.document={addEventListener:(_,callback)=>{click=callback;}};
  let signIns=0;
  h.context.chooseSignIn=()=>{signIns++;};
  vm.runInContext(section(planner,"document.addEventListener('click', event=>{","\npanel.addEventListener('submit',event=>{"),h.context);
  click({target:{closest:()=>({dataset:{action:'choose-signin'}})}});
  assert.equal(signIns,1);
  assert(!h.calls.some(call=>call.action==='join'));
  h.context.credential='session-after-signin';
  Object.assign(h.context,{loadCalendarStatus:async()=>{},queueCalendarRefresh() {},calendarNotice:''});
  vm.runInContext(section(planner,'async function finishSignIn(','\nasync function getMicrosoftClient('),h.context);
  await h.context.finishSignIn();
  assert.equal(h.context.invite,id(70));
  assert.match(h.context.invitationLanding(),/data-action="social-join">Join<\/button>/);
  assert(!h.calls.some(call=>call.action==='join'));
  click({target:{closest:()=>({dataset:{action:'social-join'},disabled:false})}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(h.calls.filter(call=>call.action==='join'),[{action:'join',payload:{invite:id(70),connect:1}}]);
});

test('returning members open their dinner directly and blocked join uses the generic unavailable screen',async()=>{
  const h=harness({'invitation-member':{id:id(90)}});
  h.context.state.meals=[baseMeal({id:id(90)})];
  await h.context.openInvitation(id(70));
  assert.equal(h.screens.at(-1).meal.id,id(90));assert.equal(h.context.invite,null);
  assert(!h.calls.some(call=>call.action==='join'||call.action==='preview'));
  const blocked=harness({join:()=>{throw Error('This invite is unavailable.');}});
  blocked.context.invite=id(70);blocked.context.invitationPreview=baseMeal();
  await blocked.context.joinInvitation({disabled:false});
  assert.match(blocked.context.invitationLanding(),/This invite is unavailable\./);
  assert.equal(blocked.read('connectionReceipt'),null);
});

test('signed-in fragment navigation and the document click handler require an explicit Join tap',async()=>{
  const h=harness({'invitation-member':{id:null},join:{id:id(90),connected:false},list:[baseMeal({id:id(90)})]});
  let navigate, click;
  h.context.window={addEventListener:(_,callback)=>{navigate=callback;}};
  h.context.document={addEventListener:(_,callback)=>{click=callback;}};
  vm.runInContext(section(planner,"window.addEventListener('popstate',()=>{","\npanel.addEventListener('cancel',event=>{"),h.context);
  vm.runInContext(section(planner,"document.addEventListener('click', event=>{","\npanel.addEventListener('submit',event=>{"),h.context);
  h.context.location.hash='#invite='+id(70);
  h.context.readPlannerRoute = () => ({view:'dashboard', segment:'places'});
  h.context.savedSegment = 'places';
  navigate();await new Promise(resolve=>setImmediate(resolve));
  assert.match(h.context.invitationLanding(),/data-action="social-join">Join<\/button>/);
  assert(!h.calls.some(call=>call.action==='join'));
  const button={dataset:{action:'social-join'},disabled:false};
  click({target:{closest:()=>button}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(h.calls.filter(call=>call.action==='join'),[{action:'join',payload:{invite:id(70),connect:1}}]);
});

test('connected:true alone yields a quiet dismissible receipt; false and absent never do',async()=>{
  for(const connected of [true,false,undefined]) {
    const h=harness({join:{id:id(90),connected},list:[baseMeal({id:id(90)})]});
    h.context.invite=id(70);h.context.invitationPreview=baseMeal();
    await h.context.joinInvitation({disabled:false});
    const html=h.context.socialReceiptMarkup({id:id(90)});
    assert.equal(html.includes('are now connections'),connected===true);
    if(connected===true){assert.match(html,/role="status"/);assert.match(html,/>Dismiss</);}
    await h.context.socialAction('social-dismiss-receipt','',{});
    assert.equal(h.context.socialReceiptMarkup({id:id(90)}),'');
  }
});

test('the host sees invited, joined and declined guests in Who and can edit invitations',async()=>{
  const h=harness({'targets-list':[{...people[0],state:'joined'},{...people[1],state:'invited'},
    {...people[2],state:'declined'},{state:'declined'}]});
  const slot={isConnected:true,innerHTML:''}, roster={isConnected:true,innerHTML:''}, summary={innerHTML:''};
  vm.runInContext(section(planner,'function goingSummary(', '\nfunction dinnerAvatarRow('),h.context);
  h.panel.querySelector=selector=>({'.dinner-roster':roster,'.dinner-who-copy':summary,'[data-social-targets]':slot,'[data-social-picker]':h.picker})[selector]||null;
  const host=baseMeal({organizer:true});h.context.activeMeal=host;
  await h.context.loadDinnerTargets(host);
  for (const [name,status] of [['Friend 01','Joined'],['Friend 02','Invited'],['Friend 03','Can’t make it'],['Enkai member','Can’t make it']]) {
    assert(roster.innerHTML.includes(name+'<span class="dinner-person-status">'+status+'</span>'));
  }
  assert.doesNotMatch(roster.innerHTML,privateFields);
  assert.match(summary.innerHTML,/5 people · 1 going[\s\S]*Chloe hosting · 2 waiting · 2 declined/);
  await h.context.editDinnerTargets();await new Promise(resolve=>setImmediate(resolve));
  await h.context.submitSocialForm({dataset:{form:'social-targets',id:host.id},querySelector:()=>h.picker},{});
  assert.deepEqual(h.calls.find(call=>call.action==='targets-set').payload,{mealId:host.id,targets:people.slice(0,3).map(p=>p.id)});
  const before=h.calls.length;
  await h.context.loadDinnerTargets({...host,organizer:false});assert.equal(h.calls.length,before);
  assert.equal(h.context.targetsMarkup({...host,organizer:false}),'');
  assert.doesNotMatch(renderDinner(baseMeal()),/Invited in Enkai|social-targets/);
  assert.match(renderDinner(host),/Who’s coming[\s\S]*dinner-roster[\s\S]*Edit plan[\s\S]*data-social-targets/);
});

test('report explains every reason, protects identity, and offers blocking only after success',async()=>{
  const h=harness({report:{receipt:id(99),status:'PRIVATE_STATUS',account:'PRIVATE_ACCOUNT'}});
  await h.context.loadSocialChoices();await h.context.socialAction('social-report',people[0].id,{});
  assert.match(h.screens.at(-1).html,/Don't include calendar details\./);
  assert.match(h.screens.at(-1).html,/Friend 01 won't be told that you reported them or who reported them\./);
  assert.match(h.screens.at(-1).html,/maxlength="500"/);
  for(const [reason,label,description] of [
    ['spam','Spam','Unwanted invitations or junk'],
    ['harassment','Harassment','Abusive, threatening or hateful behaviour'],
    ['impersonation','Impersonation','Pretending to be someone else'],
    ['private_info','Private information',"Shared someone's private details, like an address or phone number"],
    ['other','Other','']]) {
    assert(h.screens.at(-1).html.includes('value="'+reason+'"'));
    assert(h.screens.at(-1).html.includes(label+(description?' — '+description:'')));
  }
  assert.doesNotMatch(h.screens.at(-1).html,/Also block/);
  const form={dataset:{form:'social-report',id:people[0].id},values:[['reason','spam'],['text','x'.repeat(501)]]};
  await h.context.submitSocialForm(form,{});assert(!h.calls.some(call=>call.action==='report'));
  form.values[1][1]='Short report';await h.context.submitSocialForm(form,{});
  assert.equal(h.screens.at(-1).title,'Report sent');
  assert.match(h.screens.at(-1).html,/Report sent\. Thanks — we review every report\. Friend 01 isn't notified\./);
  assert.match(h.screens.at(-1).html,/>Also block Friend 01<\/button>/);
  assert.doesNotMatch(h.screens.at(-1).html,/PRIVATE_|Short report|open|reviewing/i);
  assert(!h.calls.some(call=>call.action==='block'));
  await h.context.socialAction('social-block',people[0].id,{textContent:'Also block Friend 01'});
  assert.match(h.screens.at(-1).html,/They won’t be notified\. No reason is shared\./);
  assert(!h.calls.some(call=>call.action==='block'));
  await h.context.socialAction('social-confirm','',{disabled:false});
  assert.deepEqual(h.calls.find(call=>call.action==='block').payload,{id:people[0].id});
});

test('invitation reports send invite; joined-dinner reports send mealId; hosts cannot report',async()=>{
  for(const invitation of [true,false]) {
    const h=harness();await h.context.loadSocialChoices();
    const meal=baseMeal({id:id(90),hostName:'Chloe Smith',organizer:false});
    h.context.invite=id(70);h.context.invitationPreview=meal;h.context.activeMeal=meal;
    assert.match(h.context.invitationLanding(),/Report this invitation/);
    assert.match(h.context.dinnerReportButton(meal),/Report this date/);
    assert.match(renderDinner(meal,false,{credential:'session-A'}),/Report this date/);
    assert.doesNotMatch(renderDinner({...meal,organizer:true},false,{credential:'session-A'}),/Report this date/);
    await h.context.socialAction(invitation?'social-report-invitation':'social-report-dinner',invitation?id(70):id(90),{});
    assert.equal(h.screens.at(-1).title,"Report Chloe's invitation");
    assert.match(h.screens.at(-1).html,/Chloe won't be told/);
    await h.context.submitSocialForm({dataset:{form:'social-report'},values:[['reason','private_info']]},{});
    assert.deepEqual(h.calls.find(call=>call.action==='report').payload,{reason:'private_info',...(invitation?{invite:id(70)}:{mealId:id(90)})});
    assert.match(h.screens.at(-1).html,/Report sent\. Thanks — we review every report\. Chloe isn't notified\./);
    assert.doesNotMatch(h.screens.at(-1).html,/Also block/);
    assert(!h.calls.some(call=>call.action==='block'||call.action==='join'));
    meal.organizer=true;
    assert.doesNotMatch(h.context.invitationLanding(),/Report this invitation/);
    assert.equal(h.context.dinnerReportButton(meal),'');
    const count=h.screens.length;
    await h.context.socialAction(invitation?'social-report-invitation':'social-report-dinner',invitation?id(70):id(90),{});
    assert.equal(h.screens.length,count);
    meal.organizer=false;h.context.credential='';
    assert.doesNotMatch(h.context.invitationLanding(),/Report this invitation/);
    assert.equal(h.context.dinnerReportButton(meal),'');
  }
});

test('signed-in invitation landing makes no social call and reports by link without joining',async()=>{
  for(const cancelled of [false,true]) {
    // Shipped previews have no meal ID or organizer field.
    const preview={title:'Invitation',hostName:'Chloe',location:'Toronto',cancelled};
    const h=harness({preview});h.context.invite=id(70);
    await h.context.loadInvitation();
    assert.deepEqual(h.calls,[{action:'preview',payload:{invite:id(70)}}]);
    assert.match(h.context.invitationLanding(),/Report this invitation/);
    assert.deepEqual(h.calls,[{action:'preview',payload:{invite:id(70)}}],'Rendering makes no network call');
    await h.context.socialAction('social-report-invitation',id(90),{});
    assert.equal(h.screens.length,0,'A stale report button cannot target another invitation');
    await h.context.socialAction('social-report-invitation',id(70),{});
    assert.equal(h.calls.length,1,'Opening report form makes no network call');
    await h.context.submitSocialForm({dataset:{form:'social-report'},values:[['reason','spam'],['text','Link report']]},{});
    assert.deepEqual(h.calls,[{action:'preview',payload:{invite:id(70)}},
      {action:'report',payload:{reason:'spam',invite:id(70),text:'Link report'}}]);
    h.context.invitationPreview.organizer=true;
    assert.doesNotMatch(h.context.invitationLanding(),/Report this invitation/);
  }
});

test('all report failures use the same neutral copy and offer no block receipt',async()=>{
  for(const error of ['rate_limit','unavailable','network','stale','selection_unavailable']) {
    const h=harness({report:()=>{throw Error(error);}});await h.context.loadSocialChoices();
    await h.context.socialAction('social-report',people[0].id,{});
    const original=h.panel.innerHTML,button={disabled:false};
    await h.context.submitSocialForm({dataset:{form:'social-report'},values:[['reason','spam']]},button);
    assert.deepEqual(h.messages,["Couldn't send right now. Try again later."]);
    assert.equal(h.panel.innerHTML,original);assert.equal(button.disabled,false);
    assert.doesNotMatch(h.panel.innerHTML,/Also block|Report sent/);
  }
});

test('social data never enters meal details, sharing, previews or session draft values',async()=>{
  const h=harness();
  vm.runInContext(section(planner,'function mealPlanDetails(','\nfunction agentCard('),h.context);
  const meal=baseMeal({targets:people,groups,connections:people,invitations:people});
  const details=h.context.mealPlanDetails(meal);
  for(const key of ['targets','groups','connections','invitations'])assert(!(key in details));
  const window={};vm.runInNewContext(fs.readFileSync('invitation-sharing.js','utf8'),{window,URL,btoa});
  assert.doesNotMatch(window.EnkaiInvites.message(meal,'https://synthetic.invalid/i'),/Friend|Private book club|PRIVATE_/);
  h.context.invitationPreview=meal;
  assert.doesNotMatch(h.context.invitationLanding(),/Friend|Private book club|PRIVATE_/);
  assert.doesNotMatch(social,/sessionStorage|localStorage|analytics|console\./);
  assert.doesNotMatch(social,/name="(?:targets|groups|connections)"/);
  await h.context.mountSocialPicker(h.picker,[people[0].id]);
  const form=createForm(h);
  h.panel.querySelector=selector=>selector==='[data-form=new]'?form:null;
  vm.runInContext(section(mobile,'function persistOpenDraft(','\nfunction restoreResponseDraft('),h.context);
  h.context.persistOpenDraft();
  assert.doesNotMatch(h.storage.get('draft'),/Friend|Private book club|PRIVATE_|targets|connections|00000001/);
});

test('social outages fail soft; sign-out and account switch erase caches and reject late responses',async()=>{
  const soft=harness({'connections-list':()=>{throw Error('offline');},'invitations-list':()=>{throw Error('offline');}});
  assert.equal(await soft.context.loadSocialChoices(),false);
  await soft.context.loadSocialInvitations();assert.equal(soft.context.invitationsMarkup(),'');
  await soft.context.mountSocialPicker(soft.picker);assert.match(soft.picker.innerHTML,/could not be loaded/);
  const h=harness({'invitations-list':[{invite:id(70),hostName:'Ana',title:'Supper'}]});
  await h.context.loadSocialChoices();await h.context.loadSocialInvitations();await h.context.mountSocialPicker(h.picker,[people[0].id]);
  Object.assign(h.context,{savedSession:()=>null,forgetSession(){},window:{},microsoftClient:null,render(){},calendarAccount:{},calendarStatusAt:0});
  vm.runInContext(section(planner,'async function signOut(','\nconst rememberSelected'),h.context);
  await h.context.signOut();
  assert.equal(h.context.credential,'');assert.equal(h.panel.innerHTML,'');
  for(const key of ['connections','groups','invitations','blocks','suggestions'])assert.equal(h.read('socialData.'+key+'.length'),0);
  assert.equal(h.read('socialData.optedOut'),false);
  assert.equal(h.read('socialData.suggestionStatusLoaded'),false);
  assert.equal(h.context.pickerIds(h.picker).length,0);
  let complete;
  h.context.credential='session-B';h.context.api=()=>new Promise(resolve=>{complete=resolve;});
  const pending=h.context.loadSocialInvitations();
  h.context.clearSocialData();h.context.credential='session-C';complete([{invite:id(70),hostName:'Old account',title:'Old dinner'}]);
  await pending;assert.equal(h.context.invitationsMarkup(),'');
  assert.match(section(planner,'async function finishSignIn(','\nasync function getMicrosoftClient('),/clearSocialData\(\)/);
});

test('all planner assets use the new cache version and social runtime is loaded before planner',()=>{
  const html=fs.readFileSync('planner.html','utf8');
  assert.match(html,/planner-social\.js\?v=20261219/);assert.doesNotMatch(html,/v=20261130/);
  assert.match(html,/supabase\/functions\/_shared\/time-preferences\.js\?v=20261219/);
  assert.match(html,/planner-notifications\.js\?v=20261219/);
  assert(html.indexOf('planner-social.js')<html.indexOf('src="planner.js'));
});

test('past-dinner suggestions project names only and hide the section when empty',async()=>{
  const h=harness({'suggestions-list':[people[2],people[0]]});
  await h.context.openFriendsGroups();
  const html=h.screens.at(-1).html;
  assert.match(html,/People from your past dates/);
  assert.match(html,/connected only if you both confirm/);
  assert.match(html,/aren't notified, and suggestions expire after 90 days/);
  assert.match(html,/>Confirm</);assert.match(html,/>Not now</);
  assert.doesNotMatch(html,privateFields);
  assert.doesNotMatch(JSON.stringify(h.read('socialData.suggestions')),privateFields);
  assert.equal(h.read('socialData.suggestions[0].name'),'Friend 01');
  const empty=harness();await empty.context.openFriendsGroups();
  assert.doesNotMatch(empty.screens.at(-1).html,/People from your past dates/);
  assert.match(empty.screens.at(-1).html,/aria-checked="true"[^>]*>Suggest people from my past dates/);
});

test('Confirm and Not now send only opaque handles and remove names with neutral receipt',async()=>{
  for(const action of ['suggestion-confirm','suggestion-dismiss']) {
    const h=harness({'connections-list':[],'suggestions-list':[people[0]],
      [action]:{ok:true,active:true,peerConfirmed:true,account:'PRIVATE_ACCOUNT'}});
    await h.context.openFriendsGroups();
    await h.context.socialAction('social-'+action,people[0].id,{disabled:false});
    assert.deepEqual(h.calls.find(call=>call.action===action),{action,payload:{id:people[0].id}});
    assert.doesNotMatch(h.screens.at(-1).html,/Friend 01|People from your past dates|peerConfirmed|PRIVATE_ACCOUNT/);
    assert.deepEqual(h.messages,action==='suggestion-confirm'?["Confirmed. If they confirm too, they'll appear in My connections."]:[]);
    assert.equal(h.read('socialData.suggestions.length'),0);
  }
});

test('suggestion switch opts out and in and stays available with an empty list',async()=>{
  let optedOut=false;
  const h=harness({'suggestions-list':()=>optedOut?[]:[people[0]],'suggestions-status':()=>({optedOut}),
    'suggestions-opt-out':()=>{optedOut=true;return {ok:true};},'suggestions-opt-in':()=>{optedOut=false;return {ok:true};}});
  await h.context.openFriendsGroups();
  await h.context.socialAction('social-suggestions-toggle','',{disabled:false});
  assert.deepEqual(h.calls.find(call=>call.action==='suggestions-opt-out').payload,{});
  assert.match(h.screens.at(-1).html,/aria-checked="false"/);
  assert.doesNotMatch(h.screens.at(-1).html,/People from your past dates|Friend 01<\/span>/);
  await h.context.socialAction('social-suggestions-toggle','',{disabled:false});
  assert.deepEqual(h.calls.find(call=>call.action==='suggestions-opt-in').payload,{});
  assert.match(h.screens.at(-1).html,/aria-checked="true"/);
  assert.match(h.screens.at(-1).html,/People from your past dates/);
});

test('suggestion outages fail soft and session changes discard late suggestions',async()=>{
  const h=harness({'suggestions-list':()=>{throw Error('offline');},'suggestions-status':()=>{throw Error('offline');}});
  await h.context.openFriendsGroups();
  assert.match(h.screens.at(-1).html,/My connections/);
  assert.doesNotMatch(h.screens.at(-1).html,/People from your past dates/);
  assert.match(h.screens.at(-1).html,/data-action="social-suggestions-toggle" disabled/);
  let complete;
  h.context.api=action=>action==='suggestions-list'?new Promise(resolve=>{complete=resolve;}):Promise.resolve({optedOut:false});
  const pending=h.context.loadSocialSuggestions();
  h.context.clearSocialData();h.context.credential='session-B';complete([people[0]]);
  await pending;
  assert.equal(h.read('socialData.suggestions.length'),0);
  assert.equal(h.read('socialData.suggestionStatusLoaded'),false);
});

function savedPeopleContainer(h, slots = []) {
  const container = {innerHTML:'', isConnected:true, querySelectorAll:()=>slots};
  h.context.root.querySelector = selector => selector === '[data-saved-people]' ? container : null;
  return container;
}

test('My Circle People hydrates connection avatars and shared bios and opens a pending dinner without joining', async () => {
  const friends = [people[0], {...people[1], name:'hidden@example.invalid', bio:'PRIVATE_BIO'}];
  const h = harness({'connections-list':friends, 'invitations-list':[{invite:id(70), title:'Sunday ramen', hostName:'PRIVATE_HOST'}],
    'profile-list':{profiles:{
      [friends[0].id]:{name:'Avery', initials:'A', url:'https://image.invalid/photo', bio:'Ramen fan'},
      [friends[1].id]:{name:'hidden@example.invalid', bio:''}
    }}
  });
  h.context.document = {addEventListener(){}};
  vm.runInContext(fs.readFileSync('planner-profile.js','utf8'),h.context);
  const slots = friends.map(p=>({dataset:{profileHandle:p.id, profileLabel:h.read('plannerProfile').label(p.name)},
    hasAttribute:name=>name==='data-include-bio', isConnected:true}));
  const container = savedPeopleContainer(h, slots);
  await h.context.mountSavedPeople(container);
  assert.match(container.innerHTML,/Date invitations[\s\S]*Sunday ramen[\s\S]*>Open invitation<\/button>[\s\S]*>Decline<\/button>/);
  assert.match(container.innerHTML,/data-profile-handle="[^"]+"[^>]*data-include-bio/);
  assert.match(container.innerHTML,/Friend 01[\s\S]*>Set up a date</);
  assert.match(container.innerHTML,/Private book club/);
  assert.match(slots[0].innerHTML,/Profile photo of Avery[\s\S]*Ramen fan/);
  assert.match(slots[1].innerHTML,/profile-avatar[\s\S]*Enkai member/);
  assert.doesNotMatch([container.innerHTML, ...slots.map(s=>s.innerHTML)].join(''), /@|PRIVATE_|data-action="social-join"/);
  await h.context.socialAction('social-open-invite', id(70), {});
  assert.equal(h.context.invite, id(70));
  assert.equal(h.calls.at(-1).action, 'preview');
  assert(!h.calls.some(call=>call.action==='join'));
});

const ramenInvitation = {invite:id(70), title:'Sunday ramen', hostName:'Ana'};
const brunchInvitation = {invite:id(71), title:'Saturday brunch', hostName:'Jae'};

async function pendingInvitationView(responses = {}) {
  const h = harness({'invitations-list':[ramenInvitation, brunchInvitation], ...responses});
  const container = savedPeopleContainer(h);
  const slot = {isConnected:true, querySelector:()=>null};
  container.querySelector = selector => selector === '[data-people-invitations]' ? slot : null;
  await h.context.mountSavedPeople(container);
  h.panel.close();
  const button = {isConnected:true, disabled:false};
  const open = () => h.context.socialAction('social-decline-invite', ramenInvitation.invite, {});
  const confirm = () => h.context.socialAction('social-confirm-decline', ramenInvitation.invite, button);
  return {...h, container, slot, button, open, confirm};
}

test('My Circle asks before declining, leaves a cancelled invitation pending and sends one recipient action on confirm', async () => {
  let finish;
  const h = await pendingInvitationView({'invitation-decline':() => new Promise(resolve => {finish = resolve;})});
  await h.open();
  assert.equal(h.screens.at(-1).title, 'Decline invitation to Sunday ramen?');
  assert.match(h.screens.at(-1).html, /The host will see you as declined\.[\s\S]*data-action="social-confirm-decline"[^>]*>Decline<[\s\S]*data-action="close">Cancel</);
  assert(!h.calls.some(c=>c.action==='invitation-decline'));
  h.panel.close();
  await h.confirm();
  assert.match(h.container.innerHTML, /Sunday ramen/);
  assert(!h.calls.some(c=>c.action==='invitation-decline'));
  await h.open();
  const saving = h.confirm();
  assert.equal(h.button.disabled, true);
  await h.confirm();
  await h.context.socialAction('social-confirm-decline', ramenInvitation.invite, {isConnected:true});
  assert.deepEqual(h.calls.filter(c=>c.action==='invitation-decline'), [{action:'invitation-decline', payload:{invite:ramenInvitation.invite}}]);
  finish({ok:true});
  await saving;
  assert.equal(h.panel.open, false);
  assert.deepEqual(h.messages, ['Invitation declined.']);
  assert.equal(h.calls.filter(c=>c.action==='invitations-list').length, 2);
  assert.doesNotMatch(h.slot.innerHTML, /Sunday ramen/);
  assert.match(h.slot.innerHTML, /Saturday brunch/);
  assert.doesNotMatch(h.context.invitationsMarkup(), /Sunday ramen/);
});

test('a decline failure keeps the invitation, shows a neutral error and allows retry', async () => {
  let missing = true, offline = false;
  const h = await pendingInvitationView({
    'invitations-list':() => {if (offline) throw Error('offline'); return [ramenInvitation, brunchInvitation];},
    'invitation-decline':() => {if (missing) throw Error('function_missing'); return {ok:true};}
  });
  await h.open();
  await h.confirm();
  assert.equal(h.messages.at(-1), "Couldn't decline right now. Please try again.");
  assert.equal(h.panel.open, true);
  assert.equal(h.button.disabled, false);
  assert.match(h.container.innerHTML, /Sunday ramen/);
  assert.match(h.context.invitationsMarkup(), /Sunday ramen/);
  assert.equal(h.calls.filter(c=>c.action==='invitations-list').length, 1);
  missing = false;
  offline = true;
  await h.confirm();
  assert.deepEqual(h.messages, ["Couldn't decline right now. Please try again.", 'Invitation declined.']);
  assert.doesNotMatch(h.slot.innerHTML, /Sunday ramen/);
  assert.match(h.slot.innerHTML, /Saturday brunch/);
});

test('a list read started before a decline cannot restore it; a changed session ignores a late decline', async () => {
  let finishRead, count = 0;
  const h = await pendingInvitationView({
    'invitations-list':() => ++count === 2 ? new Promise(resolve => {finishRead = resolve;}) : [ramenInvitation]
  });
  const stale = h.context.loadSocialInvitations();
  await h.open();
  await h.confirm();
  finishRead([ramenInvitation]);
  await stale;
  assert.equal(h.slot.innerHTML, '');
  assert.equal(h.context.invitationsMarkup(), '');

  let finishWrite;
  const other = await pendingInvitationView({'invitation-decline':() => new Promise(resolve => {finishWrite = resolve;})});
  await other.open();
  const pending = other.confirm();
  other.context.clearSocialData();
  other.context.credential = 'session-B';
  await other.context.loadSocialInvitations();
  finishWrite({ok:true});
  await pending;
  assert.deepEqual(other.messages, []);
  assert.match(other.context.invitationsMarkup(), /Sunday ramen/);
});

test('My Circle People connects or dismisses mutual suggestions in place using existing actions', async () => {
  for (const operation of ['suggestion-confirm','suggestion-dismiss']) {
    let suggested = [people[1]];
    const h = harness({'connections-list':[], 'suggestions-list':()=>suggested,
      [operation]:()=>{ suggested=[]; return {ok:true}; }});
    const container = savedPeopleContainer(h);
    await h.context.mountSavedPeople(container);
    assert.match(container.innerHTML,/People from your past dates[\s\S]*>Connect<[\s\S]*>Dismiss</);
    await h.context.socialAction('social-'+operation, people[1].id, {closest:()=>container});
    assert.deepEqual(h.calls.find(c=>c.action===operation).payload,{id:people[1].id});
    assert.doesNotMatch(container.innerHTML,/People from your past dates|Friend 02/);
    assert.equal(h.screens.length,0);
  }
});

test('My Circle People preselects only the requested connection in the ordinary dinner picker', async () => {
  const h = harness();
  await h.context.loadSocialChoices();
  const form = {querySelectorAll:()=>[], querySelector:selector=>selector==='[data-social-picker]'?h.picker:null};
  h.panel.querySelector = selector => selector==='[data-form=new]' ? form : null;
  Object.assign(h.context, {planningPreferences:()=>({areas:[],duration:90,group:groups[0].id}), durations:[90],
    durationLabel:()=>'', EnkaiTime:{guessZone:()=>''}, timeZoneSelector:()=>'', timeInput:()=>'',
    choices:()=>'', updateTimeInputs(){}, updateSelectedRestaurants(){}, renderWizard(){}});
  vm.runInContext(section(mobile,'function wizardGuests(','\nfunction renderWizard('),h.context);
  await h.context.socialAction('social-plan-with', people[8].id, {});
  await new Promise(setImmediate);
  assert.match(h.screens.at(-1).html,/data-form="new"/);
  assert.match(h.picker.innerHTML,/1 of 11/);
  assert.deepEqual(plain(h.context.planTargets(form)), [people[8].id]);
  await h.context.socialAction('social-plan-with', id(99), {});
  assert.equal(h.screens.length,1);
});

test('My Circle People retains confirmation and refreshes after removing a connection', async () => {
  let current = [people[0]];
  const h = harness({'connections-list':()=>current, 'groups-list':[], 'connection-remove':()=>{current=[]; return {ok:true};}});
  const container = savedPeopleContainer(h);
  await h.context.mountSavedPeople(container);
  await h.context.socialAction('social-connection-remove', people[0].id, {closest:()=>container,textContent:'Remove'});
  assert(!h.calls.some(c=>c.action==='connection-remove'));
  assert.match(h.screens.at(-1).html,/won’t be notified[\s\S]*data-action="social-confirm"/);
  await h.context.socialAction('social-confirm','',{isConnected:true});
  assert.deepEqual(h.calls.find(c=>c.action==='connection-remove').payload,{id:people[0].id});
  assert.equal(h.panel.open,false);
  assert.doesNotMatch(container.innerHTML,/Friend 01/);
  assert.match(container.innerHTML,/No connections yet/);
});

test('My Circle People links to eligible hosted dates for sharing, or starts a new dinner', async () => {
  const h = harness();
  h.context.state.meals = [baseMeal({organizer:true, title:'My dinner'}),
    baseMeal({organizer:false,title:'Guest dinner'}),baseMeal({organizer:true,cancelled:true,title:'Cancelled dinner'})];
  await h.context.socialAction('social-invite-friend','',{});
  assert.match(h.screens[0].html,/data-action="meal"[^>]*>My dinner<[\s\S]*data-action="new">Set up a date/);
  assert.doesNotMatch(h.screens[0].html,/Guest dinner|Cancelled dinner/);
  assert.equal(h.calls.length, 0);
});

test('My Circle People shows sign-in, empty and retry states, and ignores late account reads', async () => {
  let offline = true;
  const h = harness({'connections-list':()=>{if(offline)throw Error('offline');return [];},
    'groups-list':[], 'suggestions-status':{optedOut:true}, 'suggestions-list':[people[0]]});
  const container = savedPeopleContainer(h);
  await h.context.mountSavedPeople(container);
  assert.match(container.innerHTML,/social-retry-people/);
  assert.doesNotMatch(container.innerHTML,/No connections yet|Friend 01/);
  offline = false;
  await h.context.socialAction('social-retry-people','',{closest:()=>container});
  assert.match(container.innerHTML,/Invite a friend[\s\S]*No connections yet[\s\S]*When someone joins a date from your link/);
  assert.doesNotMatch(container.innerHTML,/social-retry-people|Friend 01/);
  let complete;
  h.context.api = action=>action==='connections-list'?new Promise(resolve=>{complete=resolve;}):Promise.resolve([]);
  const pending = h.context.mountSavedPeople(container, true);
  h.context.clearSocialData();h.context.credential='';
  container.innerHTML=h.context.savedPeopleMarkup();
  complete(people);await pending;
  await h.context.mountSavedPeople(container);
  assert.match(container.innerHTML,/data-action="choose-signin">Sign in/);
  assert.doesNotMatch(container.innerHTML,/Friend 01|Invite a friend/);
});

test('routine renders preserve People disclosures and fresh visits reject superseded reads', async () => {
  let release, reads = 0;
  const h = harness({'connections-list':()=>++reads === 1 ? new Promise(resolve=>{release=resolve;}) : [people[1]]});
  const first = savedPeopleContainer(h);
  const loading = h.context.mountSavedPeople(first);
  let reused;
  const placeholder = {replaceWith:node=>{reused=node;}};
  assert.equal(h.context.mountSavedPeople(placeholder), loading);
  assert.equal(reused, first);
  assert.equal(reads, 1);
  h.context.mountSavedPeople(null);
  first.isConnected = false;
  const second = savedPeopleContainer(h);
  await h.context.mountSavedPeople(second);
  release([people[0]]); await loading;
  assert.deepEqual(plain(h.read('socialData.connections')),[{id:people[1].id,name:people[1].name}]);
  assert.match(second.innerHTML,/Friend 02[\s\S]*>Set up a date</);
  await h.context.mountSavedPeople(placeholder);
  assert.equal(reused, second);
  assert.equal(reads, 2);
});
