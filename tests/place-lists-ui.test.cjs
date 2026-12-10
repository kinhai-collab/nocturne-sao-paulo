const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {section,escape,planner,mobile,baseMeal,first,renderDinner} = require('./helpers/dinner-render.cjs');
const source = fs.readFileSync('planner-private.js','utf8');
const plain = v => JSON.parse(JSON.stringify(v));
const id = n => String(n).padStart(8,'0')+'-1111-4111-8111-111111111111';
const deviceKey='enkai-private-places-v1';
const localData=()=>({version:1,lastList:'device',guideSeen:{'guide:cedar':true},lists:[{id:'device',name:'Device patios',places:[
  {id:'local',name:'Device Cedar',location:'Toronto',note:'Device note',interested:['Local companion'],guideKey:'guide'}]}]});
const snapshot=(version=2)=>({account:'canonical-A',lists:[{id:id(1),name:'Account patios',version,places:[
  {id:id(2),name:'Account Cedar',location:'Toronto',note:'Private account note',placeId:'cedar',position:0}]}]});
const failure=(message,status=409)=>Object.assign(Error(message),{status});
class Values {
  constructor(form){this.values=form.values;}
  get(k){return this.values[k]??null;}
}
function harness({storage=new Map(),signedIn=true}={}) {
  const calls=[],messages=[],screens=[],controls=[],handlers={};
  const panel={open:false,childNodes:[],scrollTop:0,querySelector:()=>null,querySelectorAll:()=>controls,
    replaceChildren(...nodes){this.childNodes=nodes;},close(){this.open=false;}};
  const context=vm.createContext({credential:signedIn?'session-A':'',provider:'google',state:{meals:[],wishes:[],people:[],busy:[]},
    view:'discover',crypto,escape,FormData:Values,TextEncoder,URL,Date,Intl,panel,root:{querySelectorAll:()=>[]},
    localStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
    sessionStorage:{removeItem(){}},window:{confirm:()=>true,ENKAI_VENUES:[]},
    durations:[60,90,120],render(){},syncPinnedActionLayout(){},message:m=>messages.push(m),
    show(title,html){screens.push({title,html});panel.open=true;panel.childNodes=[{html}];},
    document:{addEventListener:(k,fn)=>{handlers[k]=fn;}},
    api:async(action,payload={})=>{calls.push({action,payload:plain(payload)});return responses[action]?await responses[action](payload):plain(snapshot());},
  });
  const responses={};
  vm.runInContext(source,context);
  vm.runInContext(section(mobile,'const guideImportMarkerPrefix', '\nfunction updateSelectedRestaurants('),context);
  const control=()=>{
    const followup={innerHTML:'',replaceChildren(){this.innerHTML='';}};
    const button={dataset:{place:JSON.stringify({name:'New Cedar',location:'Toronto',placeId:'new-cedar'})},
      parentElement:{querySelector:()=>followup},setAttribute(){},disabled:false};
    return {button,followup};
  };
  return {context,calls,messages,screens,storage,panel,responses,control,handlers,read:s=>vm.runInContext(s,context)};
}
const form=(type,values,dataset={})=>({dataset:{form:type,...dataset},values});

test('PL1/PL3: signed-out lists and long device notes stay synchronous and never call the account',()=>{
  const h=harness({signedIn:false});
  const list=h.context.createPlaceList('Device');
  h.context.savePrivatePlace({name:'Cedar'},list.id,'x'.repeat(300));
  assert.equal(h.context.lastPlaceList().places[0].note.length,300);
  assert.match(h.context.privateListsMarkup(),/Saved on this device/);
  assert.equal(h.calls.length,0);
});

test('PL2/PL3: account load offers to move private device lists; Not now retains the copy and asks on next sign-in',async()=>{
  const data=JSON.stringify(localData()),h=harness({storage:new Map([[deviceKey,data]])});
  await h.context.loadAccountPlaceLists();
  assert.match(h.context.privateImportMarkup(),/Move 1 places from this device to your account\?[\s\S]*>Move<[\s\S]*>Not now</);
  assert.doesNotMatch(h.context.privateListsMarkup(),/Device Cedar|Device note/);
  assert.match(h.context.privateListsMarkup(),/Saved to your account\. Only you can see your lists\./);
  await h.context.privateAction('private-import-later');
  assert.equal(h.context.privateImportMarkup(),'');
  assert.equal(h.storage.get(deviceKey),data);
  h.context.clearAccountPlaceLists();await h.context.loadAccountPlaceLists();
  assert.match(h.context.privateImportMarkup(),/Move 1 places/);
  assert.deepEqual(h.calls.map(c=>c.action),['lists-get','lists-get']);
});

test('PL3/PL6: Move sends only list/place fields and versions, clears both device copies, and runs once',async()=>{
  const h=harness({storage:new Map([[deviceKey,JSON.stringify(localData())],['nocturne-planner-preview-v1',JSON.stringify({wishes:localData().lists[0].places,people:['Keep']})]])});
  h.responses['lists-import']=p=>({...snapshot(3),moved:1});
  await h.context.loadAccountPlaceLists();await h.context.privateAction('private-import');
  const imported=h.calls.find(c=>c.action==='lists-import').payload;
  assert.deepEqual(imported.versions,[],'Only matching account lists need expected versions');
  assert.deepEqual(imported.lists,[{name:'Device patios',places:[{name:'Device Cedar',location:'Toronto',note:'Device note'}]}]);
  assert.doesNotMatch(JSON.stringify(imported),/Local companion|interested|guideKey|canonical-A/);
  assert.equal(JSON.parse(h.storage.get(deviceKey)).lists[0].places.length,0);
  assert.deepEqual(JSON.parse(h.storage.get('nocturne-planner-preview-v1')),{wishes:[],people:['Keep']});
  assert.equal(h.messages.at(-1),'Moved 1 places to your account.');
  h.context.clearAccountPlaceLists();await h.context.loadAccountPlaceLists();
  assert.equal(h.context.privateImportMarkup(),'');
  assert.equal(h.calls.filter(c=>c.action==='lists-import').length,1);
  h.context.credential='';assert.equal(h.context.placeLists().lists[0].places.length,0,'No legacy resurrection');
});

test('PL3: a lost import response retains the device copy and retries the same receipt',async()=>{
  const h=harness({storage:new Map([[deviceKey,JSON.stringify(localData())]])});
  await h.context.loadAccountPlaceLists();
  h.responses['lists-import']=()=>{throw Error('Offline');};
  await assert.rejects(h.context.moveDevicePlaces(),/Changes need a connection/);
  const token=h.calls.at(-1).payload.importId;
  assert.equal(JSON.parse(h.storage.get(deviceKey)).lists[0].places.length,1);
  await h.context.loadAccountPlaceLists();
  h.responses['lists-import']=()=>({...snapshot(3),moved:1});
  await h.context.moveDevicePlaces();
  assert.equal(h.calls.filter(c=>c.action==='lists-import').at(-1).payload.importId,token);
});

test('PL3: device edits after a lost response require a new import receipt',async()=>{
  const h=harness({storage:new Map([[deviceKey,JSON.stringify(localData())]])});
  await h.context.loadAccountPlaceLists();h.responses['lists-import']=()=>{throw Error('Offline');};
  await assert.rejects(h.context.moveDevicePlaces());
  const original=h.calls.at(-1).payload.importId;
  h.context.credential='';h.context.clearAccountPlaceLists();
  h.context.savePrivatePlace({name:'Later device place',location:'City'},'device','Later note');
  assert(!JSON.parse(h.storage.get(deviceKey)).importId);
  h.context.credential='session-A';await h.context.loadAccountPlaceLists();
  h.responses['lists-import']=()=>({...snapshot(3),moved:2});await h.context.moveDevicePlaces();
  const latest=h.calls.at(-1).payload;
  assert.notEqual(latest.importId,original);assert.equal(latest.lists[0].places.length,2);
});

const largeDeviceData=()=>({version:1,lastList:'large-0',lists:Array.from({length:4},(_,i)=>({
  id:'large-'+i,name:i===0?'Account patios':'Large '+i,
  places:Array.from({length:200},(_,j)=>({name:('Place '+i+' '+j).padEnd(120,'x'),location:'都'.repeat(120),note:'🍣'.repeat(100)}))
}))});
for (const loseResponse of [false,true]) test('PL3: >400 KB device import chunks bytes, keeps all places until completion'+(loseResponse?' and retries lost chunk receipts':''),async()=>{
  const data=largeDeviceData(),serialized=JSON.stringify(data);
  assert(Buffer.byteLength(serialized)>400000);
  const legacy=JSON.stringify({wishes:[{name:'Legacy place'}],people:['Keep']});
  const h=harness({storage:new Map([[deviceKey,serialized],['nocturne-planner-preview-v1',legacy]])});
  let lists=plain(snapshot().lists),applied=0,resolveLast;
  const receipts=new Map(),seenPlaces=[];
  const current=()=>({account:'canonical-A',lists:plain(lists)});
  h.responses['lists-get']=current;
  await h.context.loadAccountPlaceLists();
  assert.match(h.context.privateImportMarkup(),/Move 800 places/);
  h.responses['lists-import']=async p=>{
    assert(Buffer.byteLength(JSON.stringify({action:'lists-import',...p}))<400000);
    assert(p.lists.length<=20);assert(p.lists.every(l=>l.places.length<=200));
    const device=JSON.parse(h.storage.get(deviceKey));
    assert.equal(device.lists.reduce((n,l)=>n+l.places.length,0),800);
    assert.equal(h.storage.get('nocturne-planner-preview-v1'),legacy);
    if(receipts.has(p.importId))return {...current(),moved:receipts.get(p.importId)};
    const touched=new Set();
    for(const part of p.lists){
      let list=lists.find(l=>l.name===part.name);
      if(list)assert.equal(p.versions.find(v=>v.id===list.id)?.version,list.version,'Use latest version for split lists');
      else {list={id:id(lists.length+10),name:part.name,version:1,places:[]};lists.push(list);}
      touched.add(list);seenPlaces.push(...part.places.map(place=>place.name));
    }
    for(const list of touched)list.version++;
    const moved=p.lists.reduce((n,l)=>n+l.places.length,0);
    receipts.set(p.importId,moved);applied++;
    if(loseResponse && applied===2)throw Error('Offline');
    if(!loseResponse && seenPlaces.length===800)await new Promise(r=>{resolveLast=r;});
    return {...current(),moved};
  };
  const pending=h.context.moveDevicePlaces();
  if(loseResponse){
    await assert.rejects(pending,/Couldn't sync\. Changes need a connection/);
    const plan=JSON.parse(h.storage.get(deviceKey)).importChunks;
    assert(plan.length>1);assert.equal(new Set(plan.map(c=>c.importId)).size,plan.length);
    assert.equal(JSON.parse(h.storage.get(deviceKey)).lists.reduce((n,l)=>n+l.places.length,0),800);
    assert.equal(h.messages.length,0);
    h.context.clearAccountPlaceLists();await h.context.loadAccountPlaceLists();
    await h.context.moveDevicePlaces();
    const sent=h.calls.filter(c=>c.action==='lists-import');
    assert.equal(sent[0].payload.importId,sent[2].payload.importId);
    assert.equal(sent[1].payload.importId,sent[3].payload.importId);
  }else{
    // Let the sequential requests reach the final response, which is held back.
    while(!resolveLast)await new Promise(r=>setImmediate(r));
    assert.equal(JSON.parse(h.storage.get(deviceKey)).lists.reduce((n,l)=>n+l.places.length,0),800);
    assert.equal(h.messages.length,0);resolveLast();await pending;
  }
  assert.equal(seenPlaces.length,800);assert.equal(new Set(seenPlaces).size,800,'Retries never reapply places');
  assert.equal(JSON.parse(h.storage.get(deviceKey)).lists[0].places.length,0);
  assert.deepEqual(JSON.parse(h.storage.get('nocturne-planner-preview-v1')),{wishes:[],people:['Keep']});
  assert.equal(h.messages.at(-1),'Moved 800 places to your account.');
});

test('PL5: the actual Add a restaurant action lazily creates an account default list and saves with its version',async()=>{
  const h=harness();h.responses['lists-get']=()=>({account:'canonical-A',lists:[]});
  await h.context.loadAccountPlaceLists();assert.match(h.context.privateListsMarkup(),/shortlist in Discover/);
  vm.runInContext(section(planner,"document.addEventListener('click', event=>{", "\npanel.addEventListener('submit',event=>{"),h.context);
  h.handlers.click({target:{closest:()=>({dataset:{action:'wish-new'}})}});
  assert.match(h.screens.at(-1).html,/Saved to your account[\s\S]*maxlength="200"/);
  h.responses['list-create']=p=>({account:'canonical-A',id:id(1),lists:[{id:id(1),name:p.name,version:1,places:[]}]});
  h.responses['list-save']=p=>({account:'canonical-A',id:id(1),lists:[{id:id(1),name:'Places to try',version:2,places:[{id:id(2),...p.place}]}]});
  await h.context.submitPrivateForm(form('private-add',{name:'Manual Cedar',location:'City',list:'',note:'Patio'}));
  assert.deepEqual(h.calls.map(c=>c.action),['lists-get','list-create','list-save']);
  assert.equal(h.calls[1].payload.name,'Places to try');assert.equal(h.calls[2].payload.version,1);
  assert.equal(h.context.lastPlaceList().places[0].note,'Patio');
});

test('PL4/PL5: account save controls send versions, show follow-up, and edit notes on the server',async()=>{
  const h=harness();await h.context.loadAccountPlaceLists();
  const {button,followup}=h.control();
  h.responses['list-save']=p=>({account:'canonical-A',id:id(1),lists:[{...snapshot(3).lists[0],places:[{id:id(3),...p.place}]}]});
  await h.context.privateAction('private-save','',button);
  assert.deepEqual(h.calls.at(-1),{action:'list-save',payload:{id:id(1),version:2,place:{name:'New Cedar',location:'Toronto',note:'',placeId:'new-cedar'}}});
  assert.match(followup.innerHTML,/Saved to your account[\s\S]*Change list \/ Add note/);
  await h.context.privateAction('private-save','',button);
  assert.match(h.screens.at(-1).html,/maxlength="200"/);
  await h.context.submitPrivateForm(form('private-place',{list:id(1),note:'Account patio note'}));
  assert.equal(h.calls.at(-1).payload.version,3);
  assert.equal(h.calls.at(-1).payload.itemId,id(3));
  assert.equal(h.calls.at(-1).payload.place.note,'Account patio note');
  assert(!h.storage.has(deviceKey),'Account writes have no device-list persistence');
});

test('PL4/PL5: moving a saved place is one write with both captured list versions',async()=>{
  const h=harness();h.responses['lists-get']=()=>({...snapshot(),lists:[...snapshot().lists,{id:id(4),name:'Other',version:7,places:[]}]});
  await h.context.loadAccountPlaceLists();h.context.editPrivatePlace(id(1),id(2));
  await h.context.submitPrivateForm(form('private-place',{list:id(4),note:'Moved note'}));
  assert.deepEqual(h.calls.at(-1).payload,{id:id(4),version:7,sourceId:id(1),sourceVersion:2,sourceItemId:id(2),
    place:{name:'Account Cedar',location:'Toronto',note:'Moved note',placeId:'cedar'}});
  assert(!h.calls.some(c=>c.action==='list-remove'),'No partial two-request move');
});

test('PL4: stale editors reload the list but keep the original version and unsaved note',async()=>{
  const h=harness();await h.context.loadAccountPlaceLists();h.context.editPrivatePlace(id(1),id(2));
  h.responses['list-save']=()=>{throw failure('stale');};
  h.responses['lists-get']=()=>snapshot(9);
  const f=form('private-place',{list:id(1),note:'Unsaved edit'});
  await assert.rejects(h.context.submitPrivateForm(f),/This list changed on another device/);
  assert.equal(h.context.placeLists().lists[0].version,9);
  assert.equal(f.values.note,'Unsaved edit');assert(h.read('deviceSheet'));
  await assert.rejects(h.context.submitPrivateForm(f),/This list changed on another device/);
  assert.deepEqual(h.calls.filter(c=>c.action==='list-save').map(c=>c.payload.version),[2,2]);
});

test('PL4: offline account cache stays read-only; retry and account switch never reveal device/other-account data',async()=>{
  const h=harness({storage:new Map([[deviceKey,JSON.stringify(localData())]])});
  await h.context.loadAccountPlaceLists();
  h.responses['lists-get']=()=>{throw Error('Offline');};
  await h.context.loadAccountPlaceLists();
  const html=h.context.privateListsMarkup();
  assert.match(html,/Account Cedar/);assert.match(html,/Couldn't sync\. Changes need a connection\./);
  assert.match(html,/data-action="wish-new" disabled/);assert.doesNotMatch(html,/Device Cedar/);
  const before=h.calls.length;
  await assert.rejects(h.context.savePrivatePlace({name:'Offline edit'}),/Changes need a connection/);
  assert.equal(h.calls.length,before);
  h.context.credential='session-B';
  assert.equal(h.context.placeLists().lists.length,0);
  await h.context.loadAccountPlaceLists();
  assert.doesNotMatch(h.context.privateListsMarkup(),/Account Cedar|Device Cedar/);
  h.responses['lists-get']=()=>({account:'canonical-B',lists:[]});
  await h.context.privateAction('private-retry');assert(!h.context.listsReadOnly());
});

test('PL6: actual sign-out clears memory, saved editor nodes, and rejects late account responses',async()=>{
  const h=harness();await h.context.loadAccountPlaceLists();h.context.editPrivatePlace(id(1),id(2));
  let resolve;h.responses['lists-get']=()=>new Promise(r=>{resolve=r;});
  const pending=h.context.loadAccountPlaceLists();
  Object.assign(h.context,{clearSocialData(){},activeMeal:null,savedSession:()=>null,forgetSession(){},
    planDraftKey:'draft',responseDraftKey:'response',calendarAccount:null,calendarStatusAt:0,calendarChecks:new Map(),
    agentChecks:new Map(),hostChoices:new Map(),microsoftClient:null});
  vm.runInContext(section(planner,'async function signOut(', '\nconst rememberSelected'),h.context);
  await h.context.signOut();resolve(snapshot());await pending;
  assert.equal(h.read('accountPlaces.account'),'');assert.equal(h.read('accountPlaces.data.lists.length'),0);
  assert.equal(h.read('deviceSheet'),null);assert.equal(h.panel.innerHTML,'');
  assert.doesNotMatch(JSON.stringify([...h.storage]),/Account Cedar|Private account note/);
});

test('PL3/PL6: signing out during Move retains the device copy and discards the late response',async()=>{
  const h=harness({storage:new Map([[deviceKey,JSON.stringify(localData())]])});
  await h.context.loadAccountPlaceLists();
  let resolve;h.responses['lists-import']=()=>new Promise(r=>{resolve=r;});
  const pending=h.context.moveDevicePlaces();
  h.context.credential='';h.context.clearAccountPlaceLists();
  resolve({...snapshot(3),moved:1});
  await assert.rejects(pending,/session_changed/);
  assert.equal(JSON.parse(h.storage.get(deviceKey)).lists[0].places[0].name,'Device Cedar');
  assert.equal(h.read('accountPlaces.data.lists.length'),0);
  assert.equal(h.messages.length,0);
});

test('PL6: expired identity clears account cache and private editor DOM through the actual API handler',async()=>{
  const h=harness();await h.context.loadAccountPlaceLists();h.context.editPrivatePlace(id(1),id(2));
  h.panel.innerHTML='Private account note';
  Object.assign(h.context,{endpoint:'https://synthetic.invalid',savedSession:()=>({token:'session-A'}),forgetSession(){},
    agentChecks:new Map(),hostChoices:new Map(),clearSocialData(){},persistOpenDraft(){},activeMeal:null,
    chooseSignIn(){},fetch:async()=>({ok:false,status:401,json:async()=>({error:'Expired'})})});
  vm.runInContext(section(planner,'async function api(', '\nasync function refresh('),h.context);
  await assert.rejects(h.context.api('lists-get'),/Expired/);
  assert.equal(h.read('accountPlaces.account'),'');assert.equal(h.read('deviceSheet'),null);
  assert.equal(h.panel.innerHTML,'');assert.equal(h.context.credential,'');
});

const guideMarker='enkai-guide-imported-v1:';
const settleImports=()=>new Promise(resolve=>setImmediate(resolve));
function guideAccount(h, account='canonical-A', lists=snapshot().lists) {
  const data={account,lists:plain(lists)};
  h.responses['lists-get']=()=>plain(data);
  h.responses['list-create']=({name})=>{
    const list={id:id(91),version:1,name,places:[]};
    data.lists.push(list);
    return {...plain(data),id:list.id};
  };
  h.responses['list-save']=({id:listId,version,place})=>{
    const list=data.lists.find(l=>l.id===listId);
    assert.equal(version,list.version);
    list.places.push({id:id(92+list.places.length),...place});
    list.version++;
    return {...plain(data),id:listId};
  };
  return data;
}

test('PL5/PL6: list loads import all three guides once per account, preserving notes, removals and local hearts',async()=>{
  const h=harness(), data=guideAccount(h);
  const venues=[
    {savedKey:'mesa-favorites',id:'cedar',name:'ACCOUNT CEDAR',location:'TORONTO'},
    {savedKey:'nocturne-beyond-saved',id:'cedar',name:'Account Cedar',location:'Another city'},
    {savedKey:'nocturne-ontario-saved',id:'patio',name:'Guide patio',location:'City'},
  ];
  h.context.window.ENKAI_VENUES=venues;
  for (const v of venues) h.storage.set(v.savedKey,JSON.stringify([v.id,'unknown']));
  await h.context.loadAccountPlaceLists();await settleImports();
  assert.deepEqual(h.calls.map(c=>c.action),['lists-get','list-create','list-save','list-save']);
  assert.equal(h.calls[1].payload.name,'Places to try');
  assert.deepEqual(h.calls.slice(2).map(c=>c.payload.place),venues.slice(1).map(({name,location})=>({name,location})));
  const marker=Object.fromEntries(venues.map(v=>[v.savedKey+':'+v.id,true]));
  assert.deepEqual(JSON.parse(h.storage.get(guideMarker+data.account)),marker);
  assert.equal(h.context.lastPlaceList().id,id(1),'Background imports preserve the last used list');
  assert.equal(h.context.placeLists().lists[0].places[0].note,'Private account note');
  for (const v of venues) assert.deepEqual(JSON.parse(h.storage.get(v.savedKey)),[v.id,'unknown']);

  data.lists[1].places.shift(); // Removed from the account, still hearted on the guide.
  h.storage.set(venues[2].savedKey,'[]'); // Unhearted on the guide, still in the account.
  h.context.clearAccountPlaceLists();
  await h.context.loadAccountPlaceLists();await settleImports();
  assert.equal(h.calls.length,5);assert.equal(data.lists[1].places[0].name,'Guide patio');
  const later={savedKey:'mesa-favorites',id:'later',name:'Later place',location:'City'};
  venues.push(later);h.storage.set(later.savedKey,'["cedar","later"]');
  await h.context.loadAccountPlaceLists();await settleImports();
  assert.deepEqual(h.calls.slice(5).map(c=>c.action),['lists-get','list-save']);
  assert.equal(h.calls.at(-1).payload.id,data.lists[1].id);

  assert.deepEqual(plain(h.context.state.wishes),[]);
  h.context.storageKey='nocturne-planner-preview-v1';
  vm.runInContext(section(planner,'function save(', '\nfunction message('),h.context);
  h.context.save();
  assert.doesNotMatch(JSON.stringify([...h.storage]),/Account patios|Account Cedar|Private account note|Guide patio|Later place/i);
});

test('PL5: unavailable lists, failed creates and partial saves retry only unmarked guide hearts',async()=>{
  const h=harness(), data=guideAccount(h);
  const get=h.responses['lists-get'],create=h.responses['list-create'],save=h.responses['list-save'];
  const marker=guideMarker+data.account;
  h.context.window.ENKAI_VENUES=['one','two'].map(id=>({savedKey:'mesa-favorites',id,name:id,location:'Toronto'}));
  h.storage.set('mesa-favorites','["one","two"]');
  h.responses['lists-get']=()=>{throw Error('Offline');};
  await h.context.loadAccountPlaceLists();await settleImports();
  assert.deepEqual(h.calls.map(c=>c.action),['lists-get']);assert(!h.storage.has(marker));
  h.responses['lists-get']=get;
  h.responses['list-create']=()=>{throw failure('list_limit');};
  await h.context.loadAccountPlaceLists();await settleImports();
  assert(!h.storage.has(marker));assert.equal(h.calls.at(-1).action,'list-create');
  h.responses['list-create']=create;
  h.responses['list-save']=p=>{if(p.place.name==='two')throw Error('Offline');return save(p);};
  await h.context.loadAccountPlaceLists();await settleImports();
  assert.deepEqual(JSON.parse(h.storage.get(marker)),{'mesa-favorites:one':true});
  h.responses['list-save']=save;
  await h.context.loadAccountPlaceLists();await settleImports();
  assert.deepEqual(JSON.parse(h.storage.get(marker)),{'mesa-favorites:one':true,'mesa-favorites:two':true});
  assert.deepEqual(h.calls.filter(c=>c.action==='list-save').map(c=>c.payload.place.name),['one','two','two']);
  assert.equal(h.storage.get('mesa-favorites'),'["one","two"]');
});

test('PL6: pending guide writes leave list loads nonblocking and cannot mark another session',async()=>{
  const h=harness();guideAccount(h);
  h.context.window.ENKAI_VENUES=[{savedKey:'mesa-favorites',id:'new',name:'Guide place',location:'City'}];
  h.storage.set('mesa-favorites','["new"]');
  let finish;
  h.responses['list-create']=()=>new Promise(resolve=>{finish=resolve;});
  assert(await h.context.loadAccountPlaceLists());
  h.context.syncGuideSaves();await h.context.loadAccountPlaceLists();
  assert.deepEqual(h.calls.map(c=>c.action),['lists-get','list-create']);
  h.context.credential='session-B';
  const data=guideAccount(h,'canonical-B',[]);
  await h.context.loadAccountPlaceLists();await settleImports();
  assert.deepEqual(h.calls.map(c=>c.action),['lists-get','list-create','lists-get']);
  assert(!h.storage.has(guideMarker+data.account),'The new account waits for the old write to finish');
  finish(snapshot());await settleImports();
  assert(!h.storage.has(guideMarker+'canonical-A'));
  assert.deepEqual(JSON.parse(h.storage.get(guideMarker+data.account)),{'mesa-favorites:new':true});
  assert.equal(h.context.placeLists().lists[0].places[0].name,'Guide place');
  h.context.credential='session-A';guideAccount(h);
  await h.context.loadAccountPlaceLists();await settleImports();
  assert.deepEqual(JSON.parse(h.storage.get(guideMarker+'canonical-A')),{'mesa-favorites:new':true});
});

test('PL5: a stale user edit cannot unlock a guide import launched by the conflict reload',async()=>{
  const h=harness();guideAccount(h);
  await h.context.loadAccountPlaceLists();
  h.context.window.ENKAI_VENUES=[{savedKey:'mesa-favorites',id:'new',name:'Guide place',location:'City'}];
  h.storage.set('mesa-favorites','["new"]');
  h.responses['list-rename']=()=>{throw failure('stale');};
  const create=h.responses['list-create'];let finish;
  h.responses['list-create']=p=>new Promise(resolve=>{finish=()=>resolve(create(p));});
  await assert.rejects(h.context.renamePlaceList(id(1),'Updated name'),/changed on another device/);
  assert(h.context.listsReadOnly());assert.equal(h.calls.at(-1).action,'list-create');
  finish();await settleImports();
  assert(!h.context.listsReadOnly());
  assert.deepEqual(JSON.parse(h.storage.get(guideMarker+'canonical-A')),{'mesa-favorites:new':true});
});

test('PL5: synced From your lists chooses only venue fields and supports confirmed host/guest save controls',async()=>{
  const h=harness();await h.context.loadAccountPlaceLists();
  assert.match(h.context.fromYourListsMarkup(),/From your lists[\s\S]*Account Cedar/);
  const venues={value:'[]'},location={value:''},input={value:'',form:{dataset:{flow:'restaurant'},querySelector:s=>s==='[name=venues]'?venues:location}};
  h.panel.querySelector=s=>s==='[name=restaurants]'?input:s==='[name=location]'?location:null;
  Object.assign(h.context,{autofillTimeZone(){},updateSelectedRestaurants(){},persistOpenDraft(){}});
  h.context.privateAction('private-use-place',id(2),{dataset:{list:id(1)}});
  assert.equal(input.value,'Account Cedar');assert.equal(location.value,'Toronto');
  assert.deepEqual(JSON.parse(venues.value),[{name:'Account Cedar',placeId:'cedar'}]);
  assert.doesNotMatch(venues.value,/Private account note|Account patios/);
  for(const organizer of [true,false]) assert.match(renderDinner(baseMeal({organizer,selectedTime:first,restaurant:'Cedar'})),/data-action="private-save"/);
  assert.match(fs.readFileSync('group-finder.js','utf8'),/privateSaveControl/);
});

test('PL1/PL4: capacity errors leave the server snapshot usable and planning preferences device-only',async()=>{
  const h=harness();await h.context.loadAccountPlaceLists();
  h.responses['list-create']=()=>{throw failure('list_limit');};
  await assert.rejects(h.context.createPlaceList('Overflow'),/up to 20 lists/);
  assert(!h.context.listsReadOnly());assert.equal(h.context.placeLists().lists.length,1);
  h.context.socialData={groups:[],loaded:true};h.context.setPlanningPreferences(90,'Toronto','');
  assert.equal(JSON.parse(h.storage.get('enkai-planning-preferences-v1')).areas[0],'Toronto');
  assert(!h.calls.some(c=>c.action.includes('preferences')));
});

function savedActions(h) {
  const status = {}, plan = {}, sort = {focus() {}};
  h.context.root.querySelector = selector => ({
    '[data-evening-status]': status, '[data-action=private-plan-evening]': plan, '[data-action=private-sort-places]': sort,
  })[selector];
  vm.runInContext(section(planner, "document.addEventListener('click', event=>{", "\npanel.addEventListener('submit'"), h.context);
  function click(action, list, id) {
    const button = {dataset: {action, list, id}, setAttribute(key, value) {this[key] = value;}};
    h.handlers.click({target: {closest: selector => selector === 'button' ? button : null}});
    return button;
  }
  return {click, status, plan};
}

test('My Circle Places hands selected restaurants across lists to the existing single-place and poll wizards', async () => {
  const h = harness(), firstList = snapshot().lists[0], secondList = {id:id(4), name:'Private picks', places:[
    {id:id(5), name:'Juniper', note:'A private note', location:'Montreal', placeId:'juniper'},
  ]};
  h.responses['lists-get'] = () => ({account:'A', lists:[firstList, secondList]});
  await h.context.loadAccountPlaceLists();
  const {click, status, plan} = savedActions(h);
  const venues = {};
  h.panel.querySelector = () => ({querySelector: selector => selector === '[name=venues]' ? venues : null, querySelectorAll:() => []});
  Object.assign(h.context, {
    activeMeal:null, activeWish:null, wizardStep:0, EnkaiTime:{guessZone:()=>''}, timeZoneSelector:()=>'', timeInput:()=>'', durationLabel:()=>'', socialPickerSlot:()=>'',
    updateTimeInputs(){}, updateSelectedRestaurants(){}, mountSocialPicker(){}, renderWizard(){},
  });
  vm.runInContext(section(planner, 'function restaurantPicker(', '\nfunction browseRestaurants('), h.context);
  vm.runInContext(section(planner, 'function mealForm(', '\nfunction hasConflict('), h.context);
  vm.runInContext(section(mobile, 'function wizardGuests(', '\nfunction renderWizard('), h.context);

  assert.match(h.context.privateListsMarkup(), /private-plan-evening" disabled/);
  assert.equal(click('private-pick-place', firstList.id, firstList.places[0].id)['aria-pressed'], 'true');
  assert.equal(status.textContent, '1 of 5 selected');
  assert.equal(plan.disabled, false);
  click('private-plan-evening');
  assert.match(h.screens.at(-1).html, /data-flow="restaurant"[\s\S]*name="restaurants"[^>]*>Account Cedar<\/textarea>/);
  assert.deepEqual(JSON.parse(venues.value), [{name:'Account Cedar', placeId:'cedar'}]);
  click('private-pick-place', secondList.id, secondList.places[0].id);
  click('private-plan-evening');
  const html = h.screens.at(-1).html;
  assert.match(html, /data-flow="date"[\s\S]*name="restaurants"[^>]*>Account Cedar\nJuniper<\/textarea>/);
  assert.match(html, /name="location"[^>]*value="Toronto"/);
  assert.match(html, /name="title"[^>]*value="Dinner with friends"/);
  assert.deepEqual(JSON.parse(venues.value), [{name:'Account Cedar', placeId:'cedar'}, {name:'Juniper', placeId:'juniper'}]);
  assert.doesNotMatch(JSON.stringify(h.read('activeWish')), /Private picks|private note|Account patios|account note/i);
  assert.deepEqual(h.calls.map(call=>call.action), ['lists-get']);
});

test('My Circle Places preserves selections through sorting, enforces distinct poll choices and drops removed picks', async () => {
  const h = harness(), names = ['Zephyr', 'Birch', 'Ash', 'Cedar', 'Elm', 'Pine', 'ZEPHYR'];
  const list = {id:id(1), name:'Restaurants', places:names.map((name, i)=>({id:id(2+i), name}))};
  h.responses['lists-get'] = () => ({account:'A', lists:[list]});
  await h.context.loadAccountPlaceLists();
  const {click, status} = savedActions(h);
  click('private-pick-place', list.id, id(2));
  click('private-pick-place', list.id, id(8));
  assert.match(h.messages.at(-1), /already selected/);
  click('private-sort-places');
  const sorted = h.context.privateListsMarkup();
  assert(sorted.indexOf('>Ash<') < sorted.indexOf('>Zephyr<'));
  assert.equal(h.context.placeLists().lists[0].places[0].name, 'Zephyr');
  for (const i of [3,4,5,6,7]) click('private-pick-place',list.id,id(i));
  assert.equal(status.textContent, '5 of 5 selected');
  assert.match(h.messages.at(-1), /up to five/);
  assert.equal(click('private-pick-place', list.id, id(2))['aria-pressed'], 'false');
  list.places = [];
  await h.context.loadAccountPlaceLists();
  const empty = h.context.privateListsMarkup();
  assert.match(empty, /Where would you like to go\?/);
  assert.match(empty, /data-view="discover"/);
  assert.doesNotMatch(empty, /private-plan-evening/);
  assert.equal(h.read('eveningPicks.length'), 0);
});

test('signed-out My Circle Places keeps device management and requires sign-in to plan', () => {
  const h = harness({signedIn:false, storage:new Map([[deviceKey, JSON.stringify(localData())]])});
  let prompted = false;
  h.context.chooseSignIn = () => { prompted = true; };
  const {click} = savedActions(h), html = h.context.privateListsMarkup();
  assert.match(html, /Device Cedar/);
  for (const action of ['wish-new', 'private-list-new', 'private-list-rename', 'private-list-delete', 'private-edit']) {
    assert(html.includes('data-action="' + action + '"'));
  }
  click('private-pick-place', 'device', 'local');
  click('private-plan-evening');
  assert(prompted);
  assert.equal(h.calls.length, 0);
});
