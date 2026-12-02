import {strict as assert} from 'node:assert';
import {exportJWK, generateKeyPair, SignJWT} from 'npm:jose@6.2.12';
import {syncDinner,checkConflicts,calendarAction,schedulingBusyCheck,eventsInRange,digest,finishConnection} from '../supabase/functions/_shared/calendar.ts';
import {ServerDelegate} from '../supabase/functions/_shared/scheduling.ts';
import {scheduleKey} from '../supabase/functions/_shared/calendar-core.ts';
const b64=(b:Uint8Array)=>btoa(String.fromCharCode(...b)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const encoder=new TextEncoder();
const testKey=new Uint8Array(32).fill(7);
// This test module has its own worker; use synthetic config without env permissions.
const syntheticEnv:Record<string,string>={CALENDAR_ENCRYPTION_KEY:b64(testKey),SUPABASE_URL:'https://backend.example.test'};
for(const p of ['GOOGLE','MICROSOFT']) {syntheticEnv['CALENDAR_'+p+'_CLIENT_ID']='test';syntheticEnv['CALENDAR_'+p+'_CLIENT_SECRET']='test';}
Deno.env.get=key=>syntheticEnv[key];
async function cipher(role:string,provider:string) {
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const key=await crypto.subtle.importKey('raw',testKey,'AES-GCM',false,['encrypt']);
  return b64(iv)+'.'+b64(new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode(provider+':'+role)},key,encoder.encode(role))));
}
function memoryDB(tables:Record<string,any[]>) {
  return {from(table:string){
    tables[table]??=[];
    let filters:((r:any)=>boolean)[]=[],op='select',value:any,options:any={},one=false;
    const q:any={select(){return q;},eq(k:string,v:any){filters.push(r=>r[k]===v);return q;},neq(k:string,v:any){filters.push(r=>r[k]!==v);return q;},in(k:string,v:any[]){filters.push(r=>v.includes(r[k]));return q;},
      lt(k:string,v:string){filters.push(r=>r[k]<v);return q;},gt(k:string,v:string){filters.push(r=>r[k]>v);return q;},
      delete(){op='delete';return q;},insert(v:any){op='insert';value=v;return q;},update(v:any){op='update';value=v;return q;},upsert(v:any,o:any){op='upsert';value=v;options=o;return q;},
      maybeSingle(){one=true;return q;},single(){one=true;return q;},then(resolve:any){
        let rows=tables[table].filter(r=>filters.every(f=>f(r)));
        if(op==='delete')tables[table]=tables[table].filter(r=>!rows.includes(r));
        if(op==='insert'){const r={event_key:crypto.randomUUID(),...structuredClone(value)};tables[table].push(r);rows=[r];}
        if(op==='upsert'){const keys=options.onConflict.split(',');let r=tables[table].find(r=>keys.every((k:string)=>r[k]===value[k]));if(r)Object.assign(r,structuredClone(value));else{r=structuredClone(value);tables[table].push(r);}rows=[r];}
        if(op==='update')rows.forEach(r=>Object.assign(r,structuredClone(value)));
        return Promise.resolve({data:structuredClone(one?rows[0]||null:rows),error:null}).then(resolve);
      }};return q;
  }};
}

const webPlanner='https://kinhai-collab.github.io/nocturne-sao-paulo/planner.html';
const webFallback=webPlanner+'?view=settings&calendar=failed';
const appFallback='enkai://calendar?calendar=failed&view=settings';
const dinnerId='329a9963-646e-4f15-8090-d1b4e94628f0';
const nativeOrigin='capacitor://localhost';
const websiteOrigin='https://kinhai-collab.github.io';

async function beginCalendar(db:ReturnType<typeof memoryDB>,origin:string|null,input:Record<string,unknown>) {
  const start=await calendarAction(db,'test-account',{action:'calendar-connect',provider:'google',...input},origin);
  assert.ok('url' in start);
  return new URL(start.url).searchParams.get('state')!;
}
function callback(state:string) {
  const url=new URL('/functions/v1/calendar-callback',syntheticEnv.SUPABASE_URL);
  url.search=new URLSearchParams({state,code:'private-code',access_token:'private-access',id_token:'private-id',
    refresh_token:'private-refresh',returnTo:'app',meal:'untrusted',theme:'untrusted'}).toString();
  return url;
}

Deno.test('Calendar app states require the exact Origin and opt-in and can be consumed only once',async()=>{
  for(const [origin,returnTo,app] of [
    [nativeOrigin,'app',true],[nativeOrigin,undefined,false],[nativeOrigin,'APP',false],
    [websiteOrigin,'app',false],[null,'app',false],['capacitor://localhost.invalid','app',false],
    ['capacitor://localhost/','app',false],
  ] as const) {
    const tables={meal_calendar_oauth_states:[] as any[]},db=memoryDB(tables);
    const state=await beginCalendar(db,origin,{returnTo,origin:nativeOrigin,theme:'unrecognized'});
    assert.match(state,app?/^app\.[\w-]{43}$/:/^[\w-]{43}$/);
    assert.equal(tables.meal_calendar_oauth_states[0].state_hash,await digest(state));
    const changed=app?state.slice(4):'app.'+state;
    assert.equal(await finishConnection(db,callback(changed)),app?webFallback:appFallback);
    const url=callback(state);
    url.searchParams.set('error','private-provider-error');
    assert.equal(await finishConnection(db,url),app?'enkai://calendar?calendar=cancelled&view=settings&theme=supper-club':
      webPlanner+'?theme=supper-club&view=settings&calendar=cancelled');
    assert.equal(await finishConnection(db,url),app?appFallback:webFallback);
  }
});

Deno.test('Rejected calendar states return only the fixed settings failure for their channel',async()=>{
  for(const app of [true,false]) {
    const tables={meal_calendar_oauth_states:[] as any[]},db=memoryDB(tables);
    const expired=await beginCalendar(db,app?nativeOrigin:websiteOrigin,{returnTo:'app',id:dinnerId,theme:'after-hours'});
    tables.meal_calendar_oauth_states[0].expires_at='2000-01-01T00:00:00.000Z';
    const prefix=app?'app.':'';
    for(const invalid of [expired,prefix+'a'.repeat(43),prefix+'a'.repeat(201),prefix]) {
      const url=callback(invalid);
      url.searchParams.set('error','private-provider-error');
      assert.equal(await finishConnection(db,url),app?appFallback:webFallback);
    }
  }
  const missing=callback('');
  missing.searchParams.delete('state');
  assert.equal(await finishConnection(memoryDB({}),missing),webFallback);
});

Deno.test('Calendar state lookup failures return to the originating channel',async()=>{
  const unavailable={from(){throw Error('Calendar storage is unavailable.');}};
  assert.equal(await finishConnection(unavailable,callback('app.'+'a'.repeat(43))),appFallback);
  assert.equal(await finishConnection(unavailable,callback('a'.repeat(43))),webFallback);
});

Deno.test('Calendar callback returns only status, destination and theme for both providers and channels',async()=>{
  const {privateKey,publicKey}=await generateKeyPair('RS256');
  const jwk=await exportJWK(publicKey);
  for(const provider of ['google','microsoft'])for(const app of [true,false]) {
    for(const status of ['connected','cancelled','failed','unavailable']) {
      const tables={meal_calendar_oauth_states:[] as any[]},db=memoryDB(tables);
      const meal=status==='connected'||status==='failed';
      const theme=meal?'after-hours':'supper-club';
      const state=await beginCalendar(db,app?nativeOrigin:websiteOrigin,{provider,returnTo:'app',theme,id:meal?dinnerId:undefined});
      const {nonce}=tables.meal_calendar_oauth_states[0];
      const url=callback(state);
      if(status==='cancelled')url.searchParams.set('error','private-provider-error');
      const original=globalThis.fetch;
      globalThis.fetch=async(resource)=>{
        const endpoint=String(resource);
        if(endpoint.endsWith('/token')) {
          if(status==='failed')return Response.json({error:'private-provider-error'},{status:400});
          if(status==='unavailable')throw new DOMException('private-provider-error','TimeoutError');
          const google=provider==='google';
          const idToken=await new SignJWT({sub:'test-subject',nonce,email:'owner@example.test',email_verified:true})
            .setProtectedHeader({alg:'RS256'}).setAudience('test').setIssuedAt().setExpirationTime('5m')
            .setIssuer(google?'https://accounts.google.com':'https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0')
            .sign(privateKey);
          return Response.json({id_token:idToken,refresh_token:'private-refresh',access_token:'private-access',
            scope:google?'https://www.googleapis.com/auth/calendar.events':'Calendars.ReadWrite'});
        }
        if(endpoint.endsWith('/certs')||endpoint.endsWith('/keys'))return Response.json({keys:[jwk]});
        if(endpoint.startsWith('https://graph.microsoft.com/v1.0/me/calendar?'))return Response.json({owner:{address:'owner@example.test'}});
        throw Error('Unexpected provider request');
      };
      try {
        const expected=app?'enkai://calendar?calendar='+status+'&'+(meal?'meal='+dinnerId:'view=settings')+'&theme='+theme:
          webPlanner+'?theme='+theme+(meal?'':'&view=settings')+'&calendar='+status+(meal?'#meal='+dinnerId:'');
        assert.equal(await finishConnection(db,url),expected);
      }finally{globalThis.fetch=original;}
    }
  }
});
for(const hostProvider of ['google','microsoft'])for(const guestProvider of ['google','microsoft']) {
  Deno.test(`${hostProvider} organizer → ${guestProvider} guest: create, accept, repeat, change, cancel`,async()=>{
    const d={title:'Test dinner',selectedTime:'2026-12-24T17:00:00.000Z',duration:90,timeZone:'America/Toronto',restaurant:'Test',location:'Toronto',calendarEnabled:true,status:'Unbooked',times:['2026-12-24T17:00:00.000Z']};
    const connections=await Promise.all([['host',hostProvider],['guest',guestProvider]].map(async([role,provider])=>({account:role,provider,subject:role,email:role+'@example.com',refresh_cipher:await cipher(role,provider),status:'connected'})));
    const tables:any={meal_plans:[{id:'meal',owner:'host',details:d}],meal_plan_members:[{meal_id:'meal',account:'guest',response:{attendance:'going',calendarAccept:true,confirmedSchedule:scheduleKey(d)}}],
      meal_calendar_connections:connections,meal_calendar_profiles:[],meal_calendar_events:[],meal_calendar_replies:[]};
    const db=memoryDB(tables);let hostEvent:any=null,guestResponse='needsAction',created=0,accepted=0,deleted=0,guestDelay=3600000,guestMissing=false,guestUnavailable=false,delayDeclineReceipt=false;
    const original=globalThis.fetch;
    globalThis.fetch=(async(input:any,init:any={})=>{
      const url=new URL(String(input)),method=init.method||'GET';
      if(url.pathname.endsWith('/token'))return Response.json({access_token:new URLSearchParams(init.body).get('refresh_token')});
      const role=init.headers.Authorization.split(' ')[1],google=url.hostname==='www.googleapis.com';
      const start=new Date(Date.parse(d.selectedTime)+(role==='guest'?guestDelay:0)).toISOString();
      const end=new Date(Date.parse(start)+d.duration*60000).toISOString();
      const observed=role==='host'&&delayDeclineReceipt?'needsAction':guestResponse;
      const convert=()=>google?{id:role==='host'?hostEvent.id:'incoming',iCalUID:'uid',start:{dateTime:start},end:{dateTime:end},attendees:[{email:'guest@example.com',self:role==='guest',responseStatus:observed}]}:
        {id:role==='host'?hostEvent.id:'incoming',iCalUId:'uid',start:{dateTime:start},end:{dateTime:end},responseStatus:{response:observed==='tentative'?'tentativelyAccepted':observed},attendees:[{emailAddress:{address:'guest@example.com'},status:{response:observed}}]};
      if(role==='host') {
        if(method==='GET')return Response.json(url.searchParams.has('$filter')?{value:hostEvent?[convert()]:[]}:convert());
        if(method==='POST'){
          if(hostEvent&&google)return Response.json({error:'Duplicate'},{status:409});
          created++;hostEvent={...JSON.parse(init.body),id:google?JSON.parse(init.body).id:'outgoing'};
          throw Error('Connection lost after provider created the event');
        }
        if(method==='PATCH'){Object.assign(hostEvent,JSON.parse(init.body));return Response.json(convert());}
        if(method==='DELETE'){deleted++;return new Response(null,{status:204});}
      } else {
        if(guestUnavailable)return Response.json({error:'Temporarily unavailable'},{status:503});
        if(guestMissing)return url.searchParams.has('$filter')?Response.json({value:[]}):url.searchParams.has('iCalUID')?Response.json({items:[]}):Response.json({error:'Not found'},{status:404});
        if(method==='GET')return Response.json(url.searchParams.has('iCalUID')?{items:[convert()]}:url.searchParams.has('$filter')?{value:[convert()]}:convert());
        if(method==='PATCH'){accepted++;guestResponse=JSON.parse(init.body).attendees[0].responseStatus;return Response.json(convert());}
        if(method==='POST'){accepted++;guestResponse=url.pathname.endsWith('/accept')?'accepted':url.pathname.endsWith('/tentativelyAccept')?'tentative':'declined';if(guestResponse==='declined')guestMissing=true;return new Response(null,{status:202});}
      }
      throw Error('Unexpected provider request');
    }) as typeof fetch;
    try {
      await assert.rejects(()=>syncDinner(db,'meal'),/Connection lost/);
      d.title='Edited while the create response was lost';
      assert.equal(await syncDinner(db,'meal'),false);assert.equal(accepted,0,'Do not accept an invitation for the wrong slot');
      assert.equal(tables.meal_calendar_replies[0].status,'pending');
      guestDelay=0;
      assert.equal(await syncDinner(db,'meal'),true);assert.equal(created,1);assert.equal(accepted,1);
      assert.equal(hostProvider==='google'?hostEvent.summary:hostEvent.subject,d.title,'Recovered events must reconcile edits before confirming guests');
      assert.equal(tables.meal_calendar_replies[0].status,'accepted');
      assert.equal(await syncDinner(db,'meal'),true);assert.equal(created,1);assert.equal(accepted,1,'Refresh must not send another acceptance');
      guestDelay=3600000;await syncDinner(db,'meal');assert.equal(tables.meal_calendar_replies[0].status,'changed_in_calendar');assert.equal(accepted,1,'Do not overwrite an externally changed time');guestDelay=0;
      guestUnavailable=true;assert.equal(await syncDinner(db,'meal'),false);assert.equal(tables.meal_calendar_replies[0].status,'pending','An outage is not deletion');guestUnavailable=false;
      guestMissing=true;assert.equal(await syncDinner(db,'meal'),true);assert.equal(tables.meal_calendar_replies[0].status,'changed_in_calendar');assert.equal(accepted,1,'Do not recreate a deleted invitation');guestMissing=false;
      guestResponse='declined';await syncDinner(db,'meal');assert.equal(tables.meal_calendar_replies[0].status,'changed_in_calendar');assert.equal(accepted,1,'Do not override an external RSVP');
      tables.meal_plan_members[0].response={attendance:'maybe',calendarAccept:true,confirmedSchedule:scheduleKey(d)};
      tables.meal_calendar_replies[0].desired_hash=null;
      await syncDinner(db,'meal');assert.equal(tables.meal_calendar_replies[0].status,'tentative');
      if(guestProvider==='microsoft') {
        tables.meal_plan_members[0].response={attendance:'declined',calendarAccept:true,confirmedSchedule:scheduleKey(d)};
        tables.meal_calendar_replies[0].desired_hash=null;delayDeclineReceipt=true;
        assert.equal(await syncDinner(db,'meal'),false);assert.equal(tables.meal_calendar_replies[0].status,'pending','202 plus a removed event does not prove a decline');
        delayDeclineReceipt=false;
        assert.equal(await syncDinner(db,'meal'),true);assert.equal(tables.meal_calendar_replies[0].status,'declined','The organizer must receive the decline');
        const responses=accepted;
        assert.equal(await syncDinner(db,'meal'),true);assert.equal(accepted,responses,'Do not send the same decline twice');
        tables.meal_plan_members[0].response={attendance:'going',calendarAccept:true,confirmedSchedule:scheduleKey(d)};tables.meal_calendar_replies[0].desired_hash=null;
        assert.equal(await syncDinner(db,'meal'),true);assert.equal(tables.meal_calendar_replies[0].status,'restore_in_email');assert.equal(accepted,responses,'Do not fabricate acceptance after Outlook removes the invitation');
        guestMissing=false;guestResponse='accepted';
        assert.equal(await syncDinner(db,'meal'),true);assert.equal(tables.meal_calendar_replies[0].status,'accepted');
      }
      d.selectedTime='2026-12-25T17:00:00.000Z';tables.meal_plan_members[0].response={attendance:'maybe',needsReconfirmation:true};
      await syncDinner(db,'meal');assert.equal(created,1);assert.equal(tables.meal_calendar_replies[0].status,'needs_confirmation');
      (d as any).cancelled=true;await syncDinner(db,'meal');assert.equal(deleted,1);assert.equal(tables.meal_calendar_events[0].status,'cancelled');
      await syncDinner(db,'meal');assert.equal(deleted,1,'Cancellation retries must be harmless');
    }finally{globalThis.fetch=original;}
  });
}
Deno.test('An unavailable calendar is unknown, never falsely conflict-free; outsiders cannot query conflicts',async()=>{
  const db=memoryDB({meal_calendar_connections:[{account:'a',provider:'google',status:'reconnect'}],meal_calendar_events:[],
    meal_plans:[{id:'meal',owner:'a',details:{times:['2026-12-24T17:00:00Z'],duration:90}}],meal_plan_members:[]});
  const result=await checkConflicts(db,'a',{id:'meal',details:{times:['2026-12-24T17:00:00Z'],duration:90}});
  assert.equal(result.status,'incomplete');assert.equal(result.options[0].checked,0);
  await assert.rejects(()=>calendarAction(db,'outsider',{action:'calendar-conflicts',id:'meal'}),/Open the dinner/);
});

Deno.test('A dated plan without a final restaurant cannot create a calendar invitation',async()=>{
  const tables:any={meal_plans:[{id:'undecided-place',owner:'host',details:{calendarEnabled:true,selectedTime:'2026-12-24T17:00:00Z',restaurant:''}}],meal_calendar_events:[]};
  assert.equal(await syncDinner(memoryDB(tables),'undecided-place'),true);
  assert.equal(tables.meal_calendar_events.length,0);
});

Deno.test('Scheduling requests omit titles/content and conflict notes are always Busy across complete pages',async()=>{
  const start='2099-12-24T17:00:00.000Z',end='2099-12-24T18:30:00.000Z';
  const connections=await Promise.all(['google','microsoft'].map(async provider=>({account:'a',provider,subject:'a',refresh_cipher:await cipher('a',provider),status:'connected'})));
  const db=memoryDB({meal_calendar_connections:connections,meal_calendar_events:[{meal_id:'meal',ical_uid:'own'}]});
  const meal={id:'meal',details:{times:[start],duration:90,timeZone:'America/Toronto'}};
  const original=globalThis.fetch;let pages=0,fail=false,ownOnly=false;
  globalThis.fetch=(async(input:any,init:any)=>{
    const url=new URL(String(input));
    if(url.pathname.endsWith('/token'))return Response.json({access_token:'synthetic'});
    if(fail)return Response.json({error:'PRIVATE_PROVIDER_ERROR'},{status:503});
    pages++;
    if(url.hostname==='www.googleapis.com') {
      const fields=url.searchParams.get('fields')!;
      assert(fields);assert.doesNotMatch(fields,/summary|description|email/);
      for(const field of ['start','end','status','transparency','eventType','self','responseStatus','nextPageToken','timeZone','iCalUID'])assert(fields.includes(field));
      const item={id:'g',iCalUID:ownOnly?'own':'other',summary:'PRIVATE_TITLE',description:'PRIVATE_BODY',start:{dateTime:start},end:{dateTime:end}};
      return Response.json({items:[{...item,iCalUID:'own'},...(url.searchParams.has('pageToken')?[item]:[])],...(!url.searchParams.has('pageToken')?{nextPageToken:'next'}:{}),timeZone:'America/Toronto'});
    }
    const select=url.searchParams.get('$select')!;
    assert(select);assert.doesNotMatch(select,/subject|body|attendees/);
    const item={id:'m',iCalUId:ownOnly?'own':'other',subject:'PRIVATE_TITLE',start:{dateTime:start},end:{dateTime:end},showAs:'busy'};
    const next=new URL(url);next.searchParams.set('page','2');
    return Response.json({value:url.searchParams.has('page')?[item]:[],...(!url.searchParams.has('page')?{'@odata.nextLink':next.href}:{})});
  }) as typeof fetch;
  try {
    const result=await checkConflicts(db,'a',meal);
    assert.equal(result.status,'checked');assert.equal(pages,4);
    assert.equal(result.options[0].conflicts.length,2);
    assert(result.options[0].conflicts.every((c:any)=>c.title==='Busy'));
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE_/);
    const candidates=[{start,durationMinutes:90,timeZone:'America/Toronto'}];
    const check=await schedulingBusyCheck(db,'a','meal');assert(check);
    assert.deepEqual(await new ServerDelegate('a',[start],check).answer(candidates),[false]);
    ownOnly=true;
    assert.deepEqual(await new ServerDelegate('a',[start],check).answer(candidates),[true],'Own dinner invites do not block');
    ownOnly=false;fail=true;
    assert.deepEqual(await new ServerDelegate('a',[start],check).answer(candidates),[false]);
    assert.equal(await schedulingBusyCheck(memoryDB({meal_calendar_connections:[]}),'a','meal'),null);
    const reconnect=await schedulingBusyCheck(memoryDB({meal_calendar_connections:[{account:'a',status:'reconnect'}]}),'a','meal');
    assert.equal(await reconnect!(candidates),'incomplete');
  }finally{globalThis.fetch=original;}
});

Deno.test('Scheduling fails closed on pagination overflow; own events and declined/transparent/all-day semantics remain intact',async()=>{
  const original=globalThis.fetch;
  let overflow=false;
  globalThis.fetch=(async()=>Response.json(overflow?{items:[],nextPageToken:'forever'}:{timeZone:'America/Toronto',items:[
    {id:'all-day',start:{date:'2099-12-24'},end:{date:'2099-12-25'}},
    {id:'declined',start:{date:'2099-12-24'},end:{date:'2099-12-25'},attendees:[{self:true,responseStatus:'declined'}]},
    {id:'transparent',start:{date:'2099-12-24'},end:{date:'2099-12-25'},transparency:'transparent'}
  ]})) as typeof fetch;
  try {
    const items=await eventsInRange({provider:'google'},'token','2099-12-24T17:00:00.000Z','2099-12-24T18:30:00.000Z','America/Toronto');
    assert.equal(items[0].start,'2099-12-24T05:00:00.000Z');
    assert.deepEqual(items.map(i=>i.busy),[true,false,false]);
    overflow=true;
    await assert.rejects(()=>eventsInRange({provider:'google'},'token','2099-12-24T17:00:00.000Z','2099-12-24T18:30:00.000Z'),/completely/);
  }finally{globalThis.fetch=original;}
});
