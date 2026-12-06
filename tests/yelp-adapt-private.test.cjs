const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { section, escape, planner, mobile, baseMeal, first, renderDinner } = require('./helpers/dinner-render.cjs');
const privateSource = fs.readFileSync('planner-private.js', 'utf8');
const social = fs.readFileSync('planner-social.js', 'utf8');
const plain = v => JSON.parse(JSON.stringify(v));
const id = n => String(n).padStart(8, '0') + '-1111-4111-8111-111111111111';
const people = Array.from({length:13}, (_, i) => ({id:id(i+1), name:'Person '+i}));
class FormValues {
  constructor(form) { this.values = form.values || []; }
  get(key) { return this.values.find(([k]) => k === key)?.[1] ?? null; }
  getAll(key) { return this.values.filter(([k]) => k === key).map(([,v]) => v); }
  has(key) { return this.values.some(([k]) => k === key); }
  entries() { return this.values[Symbol.iterator](); }
}
function harness(storage = new Map()) {
  const requests = [], handlers = {}, screens = [], messages = [];
  const picker = { innerHTML:'', querySelector:()=>null };
  const panel = { open:true, childNodes:[{id:'original wizard'}], scrollTop:55,
    querySelector:selector => selector === '[data-social-picker]' ? picker : null,
    querySelectorAll:()=>[], replaceChildren(...nodes) {this.childNodes=nodes;},
    addEventListener(name, fn) {handlers[name]=fn;}, close() {this.open=false;} };
  const context = vm.createContext({ escape, URL, URLSearchParams, Intl, Date, crypto, FormData:FormValues,
    localStorage:{getItem:key=>storage.get(key)||null,setItem:(key,v)=>storage.set(key,v),removeItem:key=>storage.delete(key)},
    window:{ENKAI_VENUES:[]}, panel, root:{querySelectorAll:()=>[]}, notice:{},
    durations:[60,90,120,150,180,240], durationLabel:m=>m+' min', state:{meals:[],wishes:[],people:[],busy:[]},
    endpoint:'https://offline.invalid/meal-planner', provider:'google', credential:'',
    document:{addEventListener(name,fn){handlers['document-'+name]=fn;}},
    show(title,html){screens.push({title,html});panel.open=true;panel.innerHTML=html;panel.childNodes=[{html}];},
    message:m=>messages.push(m), render(){}, updateSelectedRestaurants(){}, updateTimeInputs(){}, persistOpenDraft(){}, syncPinnedActionLayout(){},
    savedSession:()=>null, timeInput:value=>'<input name="time" value="'+value+'">',
    fetch:async (_, options)=>{
      const body=JSON.parse(options.body);requests.push(body);
      const result=body.action==='connections-list'?people:body.action==='groups-list'?[{id:id(80),title:'Group',members:people.slice(0,3)}]:body.action==='list'?[]:{id:id(90)};
      return {ok:true,status:200,json:async()=>result};
    },
  });
  vm.runInContext(fs.readFileSync('meal-time.js','utf8')+'\nvar EnkaiTime=window.EnkaiTime;',context);
  vm.runInContext(privateSource,context);
  vm.runInContext(social,context);
  vm.runInContext(section(mobile,'const guideImportMarkerPrefix', '\nfunction updateSelectedRestaurants('),context);
  vm.runInContext(section(planner,'async function api(', '\nasync function refresh('),context);
  vm.runInContext(section(planner,"panel.addEventListener('submit',event=>{",'\nasync function syncMeal('),context);
  context.syncMeal=(action,payload)=>context.api(action,payload);
  return {context,panel,picker,storage,requests,handlers,screens,messages,read:s=>vm.runInContext(s,context)};
}
const form = (type, values, extra={}) => ({ dataset:{form:type}, values:Object.entries(values), ...extra });
const submit = (h, f) => h.handlers.submit({target:f,preventDefault(){}});

test('PL1/PL5: legacy wishes migrate once without losing IDs, notes, companion notes or guide metadata',()=>{
  const old=[{id:'old',name:'Cedar',location:'Toronto',note:'Patio',interested:['Local companion'],guideKey:'nocturne-beyond-saved',guideId:'cedar'}];
  const storage=new Map([['nocturne-planner-preview-v1',JSON.stringify({wishes:old})]]), h=harness(storage);
  const data=h.context.placeLists();assert.equal(data.version,1);assert.equal(data.lists[0].name,'Places to try');
  assert.deepEqual(plain(data.lists[0].places),old);
  assert.deepEqual(plain(harness(storage).context.placeLists().lists[0].places),old);
  h.context.removePrivatePlace('places-to-try','old');
  assert.deepEqual(plain(harness(storage).context.placeLists().lists[0].places),[],'Old key cannot resurrect a removed place');
  assert.equal(storage.has('nocturne-planner-preview-v1'),true);
});

test('PL1/PL2/PL5: create, rename, delete lists; last-used list and notes survive reload',()=>{
  const h=harness();h.context.placeLists();
  const list=h.context.createPlaceList('Book club');
  h.context.renamePlaceList(list.id,'Patio dinners');
  h.context.savePrivatePlace({name:'Cedar',location:'Toronto'},undefined,'Ask for the patio');
  const loaded=harness(h.storage).context;
  assert.equal(loaded.lastPlaceList().name,'Patio dinners');
  assert.equal(loaded.lastPlaceList().places[0].note,'Ask for the patio');
  loaded.deletePlaceList(list.id);assert.equal(loaded.lastPlaceList().name,'Places to try');
  loaded.deletePlaceList('places-to-try');assert.equal(loaded.placeLists().lists.length,1);
  assert.match(loaded.privateListsMarkup(),/Saved on this device/);assert.equal(h.requests.length,0);
});

test('PL3/PL5: one-tap saves, follow-up changes list and note, saved tap edits or removes',()=>{
  const h=harness(), place={name:'Cedar',location:'Toronto',placeId:'cedar'}, followup={innerHTML:''};
  const button={dataset:{place:JSON.stringify(place)},parentElement:{querySelector:()=>followup}};
  h.context.privateAction('private-save','',button);
  assert.match(followup.innerHTML,/Change list \/ Add note/);assert(h.context.findSavedPlace(place));
  const list=h.context.createPlaceList('Book club');
  h.context.privateAction('private-save','',button);
  assert.match(h.screens.at(-1).html,/data-form="private-place"/);
  submit(h,form('private-place',{list:list.id,note:'Ask for patio'}));
  assert.equal(h.context.findSavedPlace(place).place.note,'Ask for patio');
  assert.equal(h.context.findSavedPlace(place).list.id,list.id);
  assert.match(h.context.privateSaveControl(place),/aria-pressed="true"/);
  h.context.privateAction('private-save','',button);h.context.privateAction('private-remove');
  assert.equal(h.context.findSavedPlace(place),null);
  assert.match(h.context.privateSaveControl(place),/aria-pressed="false"/);
});

test('PL3: shortlist, group finder and confirmed host/guest dinner render private save controls',()=>{
  assert.match(section(planner,'function updateRestaurantResults(', '\nconst googlePriceLevels'),/privateSaveControl/);
  const groupSource=fs.readFileSync('group-finder.js','utf8');assert.match(groupSource,/privateSaveControl/);
  for(const organizer of [true,false]) assert.match(renderDinner(baseMeal({organizer,selectedTime:first,restaurant:'Cedar'})),/data-action="private-save"/);
  const h=harness(), p={name:'Dinner restaurant',location:'Toronto'};
  h.context.savePrivatePlace(p,undefined,'Dinner note');
  assert.equal(h.context.findSavedPlace(p).place.note,'Dinner note');
});

function saveRenderedControl(h, html, note) {
  const encoded=html.match(/data-place="([^"]+)"/)[1], place=JSON.parse(encoded.replaceAll('&quot;','"').replaceAll('&amp;','&'));
  const button={dataset:{place:JSON.stringify(place)},parentElement:{querySelector:()=>({innerHTML:''})}};
  h.context.privateAction('private-save','',button);
  h.context.privateAction('private-save','',button);
  submit(h,form('private-place',{list:h.context.findSavedPlace(place).list.id,note}));
  assert.equal(h.context.findSavedPlace(place).place.note,note);
  return place;
}
test('PL3/PL5: rendered Where shortlist and confirmed dinner controls save a place and edit its private note',()=>{
  const h=harness(), output={};
  const nodes={'[data-restaurant-city]':{value:'Toronto'},'[data-restaurant-sort]':{value:'match'},'[data-restaurant-results]':output,'[data-google-search]':{}};
  h.panel.querySelector=selector=>nodes[selector];
  Object.assign(h.context,{restaurantReturn:{places:[{name:'Shortlist Cedar',address:'Toronto',placeId:'cedar',attributions:[]}],location:'Toronto',guest:false},
    restaurantThumbnail:()=>'',venueMaps:()=> 'https://maps.invalid',maps:()=> 'https://maps.invalid',observeRestaurantThumbnails(){}});
  vm.runInContext(section(planner,'function updateRestaurantResults(', '\nconst googlePriceLevels'),h.context);
  h.context.updateRestaurantResults({value:''});
  saveRenderedControl(h,output.innerHTML,'Shortlist patio note');
  const dinner=baseMeal({selectedTime:first,restaurant:'Dinner Cedar'});
  saveRenderedControl(h,renderDinner(dinner),'Dinner patio note');
  const reloaded=renderDinner(dinner,false,{storage:h.storage});
  assert.match(reloaded,/aria-pressed="true">Saved · Edit or remove/);assert.doesNotMatch(reloaded,/Dinner patio note|Shortlist patio note/);
});

test('PL3/PL5: rendered group shortlist uses the same private save and note flow',async()=>{
  const h=harness(), meal=baseMeal({organizer:true,selectedTime:first,restaurant:'',restaurants:[]}), output={}, status={};
  Object.assign(h.context,{activeMeal:meal,mealDateTime:()=> 'Dinner time',maps:()=> 'https://maps.invalid'});
  h.context.state.meals=[meal];
  h.context.fetch=async(_,options)=>{h.requests.push(JSON.parse(options.body));return {ok:true,status:200,json:async()=>[
    {id:'group-cedar',displayName:{text:'Group Cedar'},formattedAddress:'Toronto',rating:4.5,userRatingCount:100} ]};};
  const nodes={'[data-group-status]':status,'[data-group-results]':output,'[data-group-google-maps]':{}};
  output.replaceChildren=()=>{};h.panel.querySelector=selector=>nodes[selector];
  vm.runInContext(fs.readFileSync('group-shortlist.js','utf8'),h.context);
  vm.runInContext(fs.readFileSync('group-finder.js','utf8'),h.context);
  h.context.openGroupFinder();
  await h.context.searchGroupPlaces({elements:{city:{value:'Toronto'},food:{value:''},budget:{value:''}},querySelector:selector=>selector==='[data-diet-search]'?null:{disabled:false}});
  saveRenderedControl(h,output.innerHTML,'Group patio note');
  assert.deepEqual(h.requests,[{action:'places',city:'Toronto',food:''}]);
});

test('PL4/PL5: signed-out guide hearts import locally and From your lists selects only place fields',()=>{
  const h=harness(), list=h.context.createPlaceList('Private list');
  const p=h.context.savePrivatePlace({name:'Cedar',location:'Toronto',placeId:'cedar'},list.id,'Secret note');
  h.context.window.ENKAI_VENUES=[{name:'Guide place',location:'Toronto',id:'guide',savedKey:'nocturne-beyond-saved'}];
  h.storage.set('nocturne-beyond-saved','["guide"]');h.context.syncGuideSaves();
  assert(h.context.findSavedPlace({name:'Guide place',location:'Toronto'}));assert.equal(h.context.lastPlaceList().id,list.id);
  assert.match(h.context.fromYourListsMarkup(),/From your lists[\s\S]*Cedar/);
  const venues={value:'[]'}, input={value:'',form:{dataset:{flow:'restaurant'},querySelector:selector=>selector==='[name=venues]'?venues:null}};
  h.panel.querySelector=()=>input;
  h.context.privateAction('private-use-place',p.id,{dataset:{list:list.id}});
  assert.equal(input.value,'Cedar');assert.deepEqual(JSON.parse(venues.value),[{name:'Cedar',placeId:'cedar'}]);
  assert.doesNotMatch(venues.value,/Secret note|Private list/);
  h.storage.set('nocturne-beyond-saved','[]');
  h.context.syncGuideSaves();assert.equal(h.context.findSavedPlace({name:'Cedar',location:'Toronto'}).place.note,'Secret note');
  assert(h.context.findSavedPlace({name:'Guide place',location:'Toronto'}));assert.deepEqual(h.requests,[]);
});

test('PR1/PR3: set, edit and clear preferences; limits and stale groups are enforced locally',async()=>{
  const h=harness();h.context.credential='session';await h.context.loadSocialChoices();
  h.context.setPlanningPreferences(120,'Toronto\nNorth York',id(80));
  assert.deepEqual(plain(h.context.planningPreferences()),{duration:120,areas:['Toronto','North York'],group:id(80)});
  h.context.setPlanningPreferences(180,'Richmond Hill',id(99));
  assert.equal(h.context.planningPreferences().group,'');
  assert.throws(()=>h.context.setPlanningPreferences(90,'a\nb\nc\nd\ne\nf',''),/five areas/);
  h.context.clearPlanningPreferences();assert.deepEqual(plain(h.context.planningPreferences()),{duration:90,areas:[],group:''});
});

test('PR1/PR3: group-service failure still permits editing and clearing device preferences',async()=>{
  const h=harness();h.context.credential='session';await h.context.loadSocialChoices();h.context.setPlanningPreferences(120,'Toronto',id(80));
  h.context.clearSocialData();h.context.fetch=async()=>{throw Error('Offline');};
  await h.context.openPlanningPreferences();assert.match(h.screens.at(-1).html,/Groups could not be loaded/);
  const f=form('private-preferences',{duration:'150',areas:'North York'},{dataset:{form:'private-preferences',groupsReady:'false'}});
  submit(h,f);assert.equal(h.context.planningPreferences().duration,150);assert.equal(h.context.planningPreferences().group,id(80));
  await h.context.openPlanningPreferences();h.context.privateAction('private-preferences-clear');
  assert.equal(h.context.planningPreferences().duration,90);
});

test('PR2/PR3: own wizard prefills duration, location and valid group; guest views contain no preferences',()=>{
  const h=harness();let html,mounted;
  h.context.setPlanningPreferences(120,'PRIVATE_AREA','');
  const nodes={'[data-step-progress]':{},'[data-action=plan-next]':{},'[data-create-plan]':{}};
  const wizard={querySelector:selector=>nodes[selector],querySelectorAll:selector=>selector==='[data-step]'?[{dataset:{stepName:'Where'}},{dataset:{stepName:'Review'}}]:[]};
  h.panel.querySelector=()=>wizard;
  Object.assign(h.context,{activeWish:null,activeMeal:null,wizardStep:0,readPlanDraft:()=>null,
    timeZoneSelector:()=>'',restaurantPicker:()=>'',mountSocialPicker:(...args)=>{mounted=args;},
    show:(_,body)=>{html=body;}});
  vm.runInContext(section(mobile,'function wizardGuests(', '\nfunction validatePlanStep('),h.context);
  h.context.openPlan(null,'restaurant');
  assert.match(html,/value="PRIVATE_AREA"/);assert.match(html,/option value="120" selected/);assert.equal(mounted[4],'');
  h.context.clearPlanningPreferences();h.context.openPlan(null,'restaurant');assert.doesNotMatch(html,/PRIVATE_AREA/);assert.match(html,/option value="90" selected/);
  const guest=renderDinner(baseMeal({organizer:false,selectedTime:first,restaurant:'Cedar'}));
  assert.doesNotMatch(guest,/PRIVATE_AREA|Planning preferences|Default group/);
});

test('FC1/FC4/PR2: group chips toggle, respect 11-person cap, and default group must still exist',async()=>{
  const h=harness();h.context.credential='session';await h.context.mountSocialPicker(h.picker,[],true,[],id(80));
  assert.equal(h.context.pickerIds(h.picker).length,3);assert.match(h.picker.innerHTML,/aria-pressed="true">Group/);
  await h.context.socialAction('social-pick-group',id(80),{closest:()=>h.picker});assert.equal(h.context.pickerIds(h.picker).length,0);
  h.context.selectSocialPeople(h.picker,people.slice(0,11).map(p=>p.id));
  await h.context.socialAction('social-pick-person',people[12].id,{closest:()=>h.picker});
  assert.equal(h.context.pickerIds(h.picker).length,11);assert.match(h.picker.innerHTML,/Remove someone before adding/);
  await h.context.mountSocialPicker(h.picker,[],true,[],id(99));assert.equal(h.context.pickerIds(h.picker).length,0);
});

test('FC1/FC4: recent connections are ordered by local use, capped at six, and restricted to active connections',async()=>{
  const h=harness();h.context.credential='session';await h.context.loadSocialChoices();
  h.storage.set('enkai-recent-connections-v1',JSON.stringify(Object.fromEntries([...people.map((p,i)=>[p.id,i+1]),[id(99),999]])));
  assert.deepEqual(plain(h.context.recentSocialConnections()).map(p=>p.id),people.slice(7).reverse().map(p=>p.id));
  await h.context.mountSocialPicker(h.picker);
  assert.equal((h.picker.innerHTML.match(/data-action="social-pick-person"/g)||[]).length,6);
});

test('FC2/FC4: candidate evenings use destination zone, chosen start, count and skipped weekday; past times are skipped',()=>{
  const h=harness(), now=Date.parse('2026-11-30T15:00:00Z');
  for(const zone of ['America/Toronto','Pacific/Auckland','Pacific/Honolulu']) for(const mode of ['weeknights','weekends']) {
    const times=h.context.nextEvenings(mode,zone,{start:'19:30',count:8,skip:'1'},now);
    assert.equal(times.length,8);
    for(const t of times) {
      const day=new Date(t.slice(0,10)+'T12:00Z').getUTCDay();
      assert((mode==='weeknights'?[1,2,3,4]:[0,5,6]).includes(day));assert.notEqual(day,1);
      assert(t.endsWith('T19:30'));assert(Date.parse(h.context.EnkaiTime.toInstant(t,zone))>now);
    }
  }
  const times=h.context.nextEvenings('weeknights','America/Toronto',{},Date.parse('2026-12-01T00:01:00Z'));
  assert.equal(times[0],'2026-12-01T19:00');assert.equal(times.length,4);
  assert.throws(()=>h.context.nextEvenings('weekends','bad-zone'),/time zone/);
});

function timeWizard(h) {
  const options={innerHTML:'original editable times'}, mode={value:'fixed'}, add={hidden:true}, time={value:'2099-12-01T20:30'};
  const nodes={'#time-options':options,'[name=timeZone]':{value:'America/Toronto'},'[name=dateMode]':mode,'[data-action=add-time]':add,'[name=time]':time};
  const wizard={dataset:{flow:'restaurant'},querySelector:selector=>nodes[selector],querySelectorAll:()=>[]};
  h.panel.querySelector=selector=>selector==='.wizard'?wizard:null;
  return {wizard,options,mode,add};
}
test('FC3/FC4: Adjust changes nothing until pinned Apply; Cancel and close restore exact wizard nodes and values',()=>{
  const h=harness(), w=timeWizard(h), nodes=h.panel.childNodes;
  h.context.openTimeAdjust(w.wizard);
  assert.match(h.screens.at(-1).html,/class="pinned-action"><button type="submit" class="primary">Apply/);
  assert.match(h.screens.at(-1).html,/name="start" required value="20:30"/);
  assert.equal(w.options.innerHTML,'original editable times');
  h.context.privateAction('private-cancel');assert.deepEqual(h.panel.childNodes,nodes);assert.equal(w.mode.value,'fixed');
  h.context.openTimeAdjust(w.wizard);
  submit(h,form('private-adjust',{start:'18:45',count:'8',skip:'2'}));
  assert.equal((w.options.innerHTML.match(/name="time"/g)||[]).length,8);assert.match(w.options.innerHTML,/T18:45/);
  assert.equal(w.mode.value,'poll');assert.equal(w.add.hidden,false);
  const applied=w.options.innerHTML;
  h.context.openTimeAdjust(w.wizard);h.context.closeDeviceSheet();assert.equal(w.options.innerHTML,applied);
  // Escape and the heading close button share the same restoration path.
  vm.runInContext(section(planner,"panel.addEventListener('cancel',event=>{", "\npanel.addEventListener('input',event=>{"),h.context);
  h.context.openTimeAdjust(w.wizard);let prevented=false;h.handlers.cancel({preventDefault(){prevented=true;}});
  assert(prevented);assert.equal(w.options.innerHTML,applied);
  vm.runInContext(section(planner,"document.addEventListener('click', event=>{", "\npanel.addEventListener('submit'"),h.context);
  h.context.openTimeAdjust(w.wizard);
  h.handlers['document-click']({target:{closest:selector=>selector==='button'?{dataset:{action:'close'}}:null}});
  assert.equal(w.options.innerHTML,applied);assert.equal(h.read('deviceSheet'),null);
});

test('PL5/PR3/FC4: capture every request body through list/save/preferences flow; generated and manual option payloads match',async()=>{
  const h=harness();h.context.credential='session';await h.context.openPlanningPreferences();
  submit(h,form('private-preferences',{duration:'180',areas:'PRIVATE_AREA_ONE\nPRIVATE_AREA_TWO',group:id(80)}));
  h.context.credential='';
  const list=h.context.createPlaceList('PRIVATE_LIST_NAME');
  h.context.savePrivatePlace({name:'Cedar',location:'Toronto'},list.id,'PRIVATE_NOTE');
  h.context.renamePlaceList(list.id,'PRIVATE_RENAMED_LIST');
  h.context.credential='session';
  const w=timeWizard(h);h.context.fillWizardTimes(w.wizard,'weeknights',{start:'19:00',count:8,skip:''});
  const values=[...w.options.innerHTML.matchAll(/value="([^"]+)"/g)].map(m=>m[1]);
  const submitDinner=times=>{
    const f=form('new',{title:'Dinner',location:'Toronto',timeZone:'America/Toronto',duration:'90',dateMode:'poll',restaurants:'Cedar'},
      {dataset:{form:'new',flow:'restaurant'},classList:{contains:()=>false},querySelectorAll:()=>times.map(value=>({value}))});
    Object.assign(h.context,{statuses:['Unbooked'],readDestinationTime:input=>h.context.EnkaiTime.toInstant(input.value,'America/Toronto'),
      split:()=>[],planTargets:()=>[],requestInFlight:false});submit(h,f);
  };
  submitDinner(values);submitDinner(values.slice());await h.context.api('list');
  h.context.credential='';h.context.deletePlaceList(list.id);h.context.clearPlanningPreferences();
  const creates=h.requests.filter(r=>r.action==='create');assert.equal(creates.length,2);assert.deepEqual(creates[0],creates[1]);
  assert.equal(creates[0].details.times.length,8);
  assert.deepEqual(Object.keys(creates[0].details).sort(),['title','location','timeZone','duration','venues','times','restaurants','guests','status','selectedTime','restaurant','attending','calendarEnabled'].sort());
  for(const body of h.requests) assert.doesNotMatch(JSON.stringify(body),/PRIVATE_|preferences|listName|note|defaultGroup|areas|"duration":180/);
  assert.deepEqual(h.requests.map(r=>r.action),['connections-list','groups-list','create','create','list']);
});
