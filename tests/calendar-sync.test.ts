import {strict as assert} from 'node:assert';
import {exportJWK, generateKeyPair, SignJWT} from 'npm:jose@6.2.12';
import {syncDinner,checkConflicts,calendarAction,schedulingBusyCheck,eventsInRange,digest,finishConnection} from '../supabase/functions/_shared/calendar.ts';
import {ServerDelegate} from '../supabase/functions/_shared/scheduling.ts';
import {eventPayload,scheduleKey} from '../supabase/functions/_shared/calendar-core.ts';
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
  function enqueueAccount(account:string){
    const owned=(tables.meal_plans||[]).filter(p=>p.owner===account).map(p=>p.id);
    const joined=(tables.meal_plan_members||[]).filter(m=>m.account===account).map(m=>m.meal_id);
    for(const meal_id of new Set([...owned,...joined]))(tables.meal_calendar_jobs??=[]).push({meal_id});
  }
  return {rpc(name:string,args:any){
    // Model the roster effects used by sync; tests/calendar-invitees.sql
    // executes the real RPC, constraints, and triggers in PGlite.
    if(name==='meal_calendar_disconnect'){
      const match=(row:any)=>row.account===args.actor&&row.provider===args.target_provider;
      const connection=tables.meal_calendar_connections.find(match);
      tables.meal_calendar_connections=tables.meal_calendar_connections.filter(row=>!match(row));
      tables.meal_calendar_oauth_states=(tables.meal_calendar_oauth_states||[]).filter(row=>!match(row));
      if(connection){
        const email=connection.email.toLowerCase();
        const remaining=tables.meal_calendar_connections.find(c=>c.account===args.actor&&c.email.toLowerCase()===email);
        const source=remaining?.provider||'disconnected';
        for(const member of tables.meal_plan_members.filter(m=>m.account===args.actor)){
          if(!tables.meal_calendar_events.some(e=>e.meal_id===member.meal_id&&e.account!==args.actor))continue;
          const rows=tables.meal_calendar_invitees??=[];
          const row=rows.find(i=>i.account===args.actor&&i.meal_id===member.meal_id&&i.email===email);
          if(row?.source===connection.provider||row?.source==='disconnected')row.source=source;
          else if(!row)rows.push({meal_id:member.meal_id,account:args.actor,email,source});
        }
      }
      enqueueAccount(args.actor);
      return {data:null,error:null};
    }
    if(name==='meal_calendar_enqueue_account')enqueueAccount(args.actor);
    else{
      assert.equal(name,'meal_calendar_enqueue');
      (tables.meal_calendar_jobs??=[]).push({meal_id:args.target});
    }
    return {data:null,error:null};
  },from(table:string){
    tables[table]??=[];
    let filters:((r:any)=>boolean)[]=[],op='select',value:any,options:any={},one=false;
    const order:string[]=[];
    let first=0,last=999;
    const q:any={select(){return q;},eq(k:string,v:any){filters.push(r=>r[k]===v);return q;},neq(k:string,v:any){filters.push(r=>r[k]!==v);return q;},in(k:string,v:any[]){filters.push(r=>v.includes(r[k]));return q;},
      lt(k:string,v:string){filters.push(r=>r[k]<v);return q;},gt(k:string,v:string){filters.push(r=>r[k]>v);return q;},
      order(key:string){order.push(key);return q;},range(from:number,to:number){first=from;last=Math.min(to,from+999);return q;},
      delete(){op='delete';return q;},insert(v:any){op='insert';value=v;return q;},update(v:any){op='update';value=v;return q;},upsert(v:any,o:any){op='upsert';value=v;options=o;return q;},
      maybeSingle(){one=true;return q;},single(){one=true;return q;},then(resolve:any){
        let rows=tables[table].filter(r=>filters.every(f=>f(r)));
        if(op==='select'){
          rows.sort((a,b)=>{
            for(const k of order){if(a[k]<b[k])return -1;if(a[k]>b[k])return 1;}
            return 0;
          });
          rows=rows.slice(first,last+1);
        }
        if(op==='delete'){
          tables[table]=tables[table].filter(r=>!rows.includes(r));
          if(table==='meal_plan_members'){
            for(const child of ['meal_calendar_invitees','meal_calendar_legacy_attendees','meal_calendar_replies']){
              if(tables[child])tables[child]=tables[child].filter(i=>!rows.some(m=>m.meal_id===i.meal_id&&m.account===i.account));
            }
          }
        }
        if(op==='insert'){const r={event_key:crypto.randomUUID(),...structuredClone(value)};tables[table].push(r);rows=[r];}
        if(op==='upsert'){
          const keys=options.onConflict.split(',');
          rows=(Array.isArray(value)?value:[value]).map(value=>{
            const existing=tables[table].find(r=>keys.every((k:string)=>r[k]===value[k]));
            if(existing){if(!options.ignoreDuplicates)Object.assign(existing,structuredClone(value));return existing;}
            const row=structuredClone(value);tables[table].push(row);return row;
          });
        }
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
type GuestProvider='google'|'microsoft';
const guestEmails={google:'google@example.test',microsoft:'outlook@example.test'};
const bothEmails=[guestEmails.google,guestEmails.microsoft];
async function connection(account:string,provider:GuestProvider,email:string){
  return {account,provider,subject:account,email,refresh_cipher:await cipher(account,provider),status:'connected'};
}

// Google organizer with independently delivered copies. Provider IDs deliberately differ
// so a direct lookup through the wrong mailbox is observable even if sync catches its 404.
async function multiCalendarDinner(existingAttendees?:string[]){
  const details={title:'Dinner',selectedTime:'2099-12-24T17:00:00.000Z',duration:90,timeZone:'UTC',
    restaurant:'Cafe',location:'Toronto',calendarEnabled:true,status:'Unbooked'};
  const vote={attendance:'going',calendarAccept:true,confirmedSchedule:scheduleKey(details)};
  const connections=await Promise.all([
    connection('host','google','host@example.test'),connection('guest','google',guestEmails.google),
    connection('guest','microsoft',guestEmails.microsoft),
  ]);
  const tables:Record<string,any[]>={meal_plans:[{id:'meal',owner:'host',details}],meal_plan_members:[{meal_id:'meal',account:'guest',response:vote}],
    meal_calendar_connections:connections,meal_calendar_profiles:[],meal_calendar_events:[],meal_calendar_replies:[],meal_calendar_invitees:[]};
  const db=memoryDB(tables);
  const oldBody=eventPayload('google','meal',details,existingAttendees||[]);
  const uid='original-ical-uid';
  let hosted:any;
  if(existingAttendees){
    hosted={...oldBody,id:'original-host-id',iCalUID:uid,attendees:existingAttendees.map(email=>({email,responseStatus:'accepted'}))};
    tables.meal_calendar_events.push({meal_id:'meal',account:'host',provider:'google',email:'host@example.test',status:'sent',
      schedule:scheduleKey(details),event_id:hosted.id,ical_uid:uid,payload_hash:await digest(JSON.stringify(oldBody))});
  }
  const responses:Record<GuestProvider,string>={google:'needsAction',microsoft:'needsAction'};
  for(const p of ['google','microsoft'] as const)if(existingAttendees?.includes(guestEmails[p]))responses[p]='accepted';
  const unavailable=new Set<GuestProvider>(),removed=new Set<GuestProvider>(),deferResponse=new Set<GuestProvider>();
  const ids={google:'google-guest-copy',microsoft:'outlook-guest-copy'};
  const wrongLookups:string[]=[],writes:GuestProvider[]=[],hostWrites:{method:string;attendees:any[];id:string;sendUpdates:string|null}[]=[];
  function fetchMock(input:any,init:any={}):Promise<Response>{
    const url=new URL(String(input)),method=init.method||'GET';
    if(url.pathname.endsWith('/token'))return Promise.resolve(Response.json({access_token:new URLSearchParams(init.body).get('refresh_token')}));
    const actor=init.headers.Authorization.split(' ')[1],provider:GuestProvider=url.hostname==='www.googleapis.com'?'google':'microsoft';
    const body=init.body?JSON.parse(init.body):null;
    if(actor==='host'){
      if(method==='POST'||method==='PATCH'){
        if(method==='POST'&&hosted)throw Error('Unexpected recreation of an existing event');
        const id=hosted?.id||body.id;
        hostWrites.push({method,attendees:structuredClone(body.attendees),id,sendUpdates:url.searchParams.get('sendUpdates')});
        hosted={...hosted,...body,id,iCalUID:uid};
      }
      assert(method==='POST'||(hosted&&url.pathname.endsWith('/'+hosted.id)));
      return Promise.resolve(Response.json(hosted));
    }
    assert.equal(actor,'guest');
    const address=guestEmails[provider],direct=!url.pathname.endsWith('/events');
    if(direct&&!url.pathname.split('/').includes(ids[provider])){
      wrongLookups.push(url.pathname);
      return Promise.resolve(new Response(null,{status:404}));
    }
    if(unavailable.has(provider))return Promise.resolve(new Response(null,{status:503}));
    const attendee=hosted?.attendees.find((a:any)=>a.email.toLowerCase()===address);
    const exists=attendee&&!removed.has(provider);
    const google=provider==='google';
    if(method!=='GET'){
      assert(exists,'The guest can only reply after the invitation arrives');
      writes.push(provider);
      if(!deferResponse.has(provider)){
        if(google){assert.equal(body.attendees[0].email,address);responses[provider]=body.attendees[0].responseStatus;}
        else{assert(url.pathname.endsWith('/accept'));responses[provider]='accepted';}
        attendee.responseStatus=responses[provider];
      }
      if(!google)return Promise.resolve(new Response(null,{status:202}));
    }
    const copy=exists?{id:ids[provider],start:hosted.start,end:hosted.end,...(google?
      {iCalUID:uid,attendees:[{email:address,self:true,responseStatus:responses[provider]}]}:
      {iCalUId:uid,responseStatus:{response:responses[provider]}})}:null;
    if(direct)return Promise.resolve(copy?Response.json(copy):new Response(null,{status:404}));
    if(google)assert.equal(url.searchParams.get('iCalUID'),uid);
    else assert.equal(url.searchParams.get('$filter'),"iCalUId eq '"+uid+"'");
    return Promise.resolve(Response.json({[google?'items':'value']:copy?[copy]:[]}));
  }
  return {db,tables,details,responses,unavailable,removed,deferResponse,writes,hostWrites,wrongLookups,fetchMock,ids,uid,
    removeHostAttendee(email:string){hosted.attendees=hosted.attendees.filter((a:any)=>a.email.toLowerCase()!==email);},
    externalReply(provider:GuestProvider,response:string){
      responses[provider]=response;hosted.attendees.find((a:any)=>a.email===guestEmails[provider]).responseStatus=response;
    },
    emails:()=>hosted?.attendees.map((a:any)=>a.email),sync:()=>syncDinner(db,'meal'),
    status:()=>tables.meal_calendar_replies.find(row=>row.account==='guest')?.status};
}
async function withCalendars(initial:string[]|undefined,test:(fixture:Awaited<ReturnType<typeof multiCalendarDinner>>)=>Promise<void>){
  const fixture=await multiCalendarDinner(initial),original=globalThis.fetch;
  const unexpected:unknown[]=[];
  globalThis.fetch=async(input,init)=>{
    try{return await fixture.fetchMock(input,init);}
    catch(error){unexpected.push(error);throw error;}
  };
  try{
    await test(fixture);
    assert.deepEqual(fixture.wrongLookups,[],'A calendar event ID belongs only to its own provider');
    assert.deepEqual(unexpected,[],'Production error handling must not hide a failed provider-mock assertion');
  }
  finally{globalThis.fetch=original;}
}

Deno.test('A guest with two calendars is invited and verified on both, independently of connection order',async()=>{
  await withCalendars(undefined,async f=>{
    // An unavailable calendar can still receive invitations. A declined member stays invited.
    f.tables.meal_plan_members.push({meal_id:'meal',account:'declined',response:{attendance:'declined'}});
    f.tables.meal_calendar_connections.push({...await connection('declined','microsoft','OTHER@example.test'),status:'reconnect'});
    // Neither an organizer address nor a differently cased duplicate should appear a second time.
    f.tables.meal_calendar_connections.push(await connection('host','microsoft','second-host@example.test'));
    for(const [account,email] of [['alias','GOOGLE@example.test'],['organizer-alias','HOST@example.test'],['second-host','SECOND-HOST@example.test']]){
      f.tables.meal_plan_members.push({meal_id:'meal',account,response:{}});
      f.tables.meal_calendar_profiles.push({account,email});
    }
    const expected=[guestEmails.google,'other@example.test',guestEmails.microsoft];
    await f.sync();
    assert.deepEqual(f.emails(),expected);
    assert.equal(f.status(),'accepted');
    assert.deepEqual(f.writes.slice().sort(),['google','microsoft']);
    f.tables.meal_calendar_connections.reverse();
    await f.sync();
    f.details.title='Updated title';
    await f.sync();
    assert.deepEqual(f.emails(),expected);
    assert.equal(f.status(),'accepted');
    assert.equal(f.writes.length,2,'No response is sent twice');
    assert.equal(f.hostWrites.filter(w=>w.method==='POST').length,1);
    assert.equal(f.hostWrites.filter(w=>w.method==='PATCH').length,1);
    for(const write of f.hostWrites)assert.deepEqual(write.attendees.map(a=>a.email),expected,'Neither creation nor a PATCH may omit an invited address');
  });
});

Deno.test('An existing Google event gains its missing Outlook attendee and repairs an old provider-mismatched reply',async()=>{
  await withCalendars([guestEmails.google],async f=>{
    f.tables.meal_calendar_connections.reverse(); // Outlook now comes first.
    const priorHash=await digest(JSON.stringify([f.uid,scheduleKey(f.details),'accepted','microsoft',guestEmails.microsoft]));
    f.tables.meal_calendar_replies.push({meal_id:'meal',account:'guest',provider:'microsoft',event_id:f.ids.google,
      desired_hash:priorHash,status:'changed_in_calendar'});
    assert.equal(await f.sync(),true);
    assert.equal(f.hostWrites.length,1);
    const patch=f.hostWrites[0];
    assert.equal(patch.method,'PATCH');assert.equal(patch.sendUpdates,'all');assert.equal(patch.id,'original-host-id');
    assert.deepEqual(patch.attendees.map(a=>a.email),bothEmails);
    assert.equal(patch.attendees[0].responseStatus,'accepted');
    assert.equal(f.tables.meal_calendar_events[0].ical_uid,f.uid);
    assert.equal(f.tables.meal_calendar_events[0].event_id,'original-host-id');
    assert.deepEqual(f.writes,['microsoft'],'The existing acceptance is verified and the new Outlook copy is accepted');
    assert.equal(f.status(),'accepted');
    assert.notEqual(f.tables.meal_calendar_replies[0].desired_hash,priorHash);
    assert.deepEqual(f.tables.meal_calendar_invitees.map(row=>row.email).sort(),bothEmails);
    await f.sync();assert.equal(f.hostWrites.length,1);assert.equal(f.writes.length,1);
  });
});

Deno.test('Legacy replies preserve an explicit external RSVP only after the same copy is rediscovered',async()=>{
  for(const response of ['declined','needsAction'])await withCalendars([guestEmails.google],async f=>{
    f.tables.meal_calendar_connections=f.tables.meal_calendar_connections.filter(c=>c.account!=='guest'||c.provider==='google');
    f.externalReply('google',response);
    const oldHash=await digest(JSON.stringify([f.uid,scheduleKey(f.details),'accepted','google',guestEmails.google]));
    f.tables.meal_calendar_replies.push({meal_id:'meal',account:'guest',provider:'google',event_id:f.ids.google,
      desired_hash:oldHash,status:'changed_in_calendar'});
    // A missing legacy copy could still be in transit. Its unbound ID cannot prove deletion.
    f.removed.add('google');
    assert.equal(await f.sync(),false);assert.equal(f.status(),'pending');assert.deepEqual(f.writes,[]);
    f.removed.delete('google');
    assert.equal(await f.sync(),true);
    if(response==='declined'){
      assert.equal(f.status(),'changed_in_calendar');assert.deepEqual(f.writes,[]);
      assert.equal(await f.sync(),true);assert.equal(f.responses.google,'declined');assert.deepEqual(f.writes,[]);
    }else{
      assert.equal(f.status(),'accepted');assert.deepEqual(f.writes,['google']);
    }
  });
});

Deno.test('A verified guest keeps an external RSVP when another address is connected',async()=>{
  await withCalendars(undefined,async f=>{
    const outlook=f.tables.meal_calendar_connections.pop();
    await f.sync();const originalHash=f.tables.meal_calendar_replies[0].desired_hash;
    assert.deepEqual(f.writes,['google']);
    f.externalReply('google','declined');
    f.tables.meal_calendar_connections.unshift(outlook);
    await f.sync();
    assert.deepEqual(f.emails(),bothEmails);
    assert.equal(f.hostWrites.at(-1)?.attendees[0].responseStatus,'declined');
    assert.equal(f.responses.google,'declined');assert.equal(f.responses.microsoft,'accepted');
    assert.notEqual(f.tables.meal_calendar_replies[0].desired_hash,originalHash);
    assert.deepEqual(f.writes,['google','microsoft']);
    assert.equal(f.status(),'accepted','The verified Outlook response counts even though Google differs');
    f.removed.add('google');
    await f.sync();assert.equal(f.status(),'accepted');assert.equal(f.writes.length,2);
    f.unavailable.add('microsoft');
    await f.sync();assert.notEqual(f.status(),'changed_in_calendar','An outage on the only matching calendar cannot establish an external change');
  });
});

Deno.test('Outlook returning 202 while its copy is unconfirmed never verifies acceptance',async()=>{
  await withCalendars(undefined,async f=>{
    f.tables.meal_calendar_connections=f.tables.meal_calendar_connections.filter(c=>c.account!=='guest'||c.provider==='microsoft');
    f.deferResponse.add('microsoft');
    assert.equal(await f.sync(),false);assert.equal(f.status(),'pending');
    assert.deepEqual(f.writes,['microsoft']);
    assert.equal(await f.sync(),false);assert.deepEqual(f.writes,['microsoft'],'A pending acknowledgment can be read again without another POST');
    f.responses.microsoft='accepted';
    assert.equal(await f.sync(),true);assert.equal(f.status(),'accepted');assert.equal(f.writes.length,1);
  });
});

Deno.test('Disconnect queues the dinner and removes only that address, including a last connection matching the profile',async()=>{
  await withCalendars(undefined,async f=>{
    f.tables.meal_calendar_profiles.push({account:'guest',email:guestEmails.google});
    await f.sync();
    for(const provider of ['microsoft','google'] as const){
      await calendarAction(f.db,'guest',{action:'calendar-disconnect',provider});
      assert.equal(f.tables.meal_calendar_jobs.pop()?.meal_id,'meal');
      await f.sync();assert.deepEqual(f.emails(),provider==='microsoft'?[guestEmails.google]:[]);
    }
  });
});

Deno.test('Profile-only invites accumulate across sign-ins',async()=>{
  await withCalendars(undefined,async f=>{
    f.tables.meal_calendar_connections=f.tables.meal_calendar_connections.filter(c=>c.account!=='guest');
    const profile={account:'guest',email:'old@example.test'};
    f.tables.meal_calendar_profiles.push(profile);
    await f.sync();assert.deepEqual(f.emails(),['old@example.test']);assert.equal(f.status(),'accept_in_email');
    profile.email='new@example.test';
    await f.sync();assert.deepEqual(f.emails(),['new@example.test','old@example.test']);
  });
});

Deno.test('Invited profile addresses survive new connections and sign-ins until the member leaves',async()=>{
  const first='prior-profile@example.test',second='other-profile@example.test';
  await withCalendars([first],async f=>{
    // Restore a pre-ledger, already-invited profile address even when calendars were connected since.
    const profile={account:'guest',email:first};f.tables.meal_calendar_profiles.push(profile);
    await f.sync();assert.deepEqual(f.emails(),[...bothEmails,first].sort());
    profile.email=second;
    await f.sync();assert.deepEqual(f.emails(),[...bothEmails,first].sort());
    f.tables.meal_plan_members.push({meal_id:'meal',account:'another',response:{}});
    f.tables.meal_calendar_profiles.push({account:'another',email:'remaining@example.test'});
    await f.sync();
    await f.db.from('meal_plan_members').delete().eq('meal_id','meal').eq('account','guest');
    await f.sync();assert.deepEqual(f.emails(),['remaining@example.test']);
    assert(!f.tables.meal_calendar_invitees.some(r=>r.account==='guest'));
  });
});

Deno.test('A linked account syncs its surviving calendars and preserves its dropped duplicate address',async()=>{
  const linked='previous-outlook@example.test';
  await withCalendars([linked],async f=>{
    // The PGlite link fixture checks how the trigger produces this canonical row.
    f.tables.meal_calendar_invitees.push({meal_id:'meal',account:'guest',email:linked,source:'legacy_candidate'},
      {meal_id:'meal',account:'guest',email:'never-invited@example.test',source:'legacy_candidate'});
    await f.sync();
    assert.deepEqual(f.emails(),[...bothEmails,linked].sort());
    await f.sync();assert.deepEqual(f.emails(),[...bothEmails,linked].sort());
    assert.equal(f.status(),'accepted');
    assert.deepEqual(f.writes.slice().sort(),['google','microsoft']);
  });
});

Deno.test('An unattributed attendee on a legacy event survives restoration while an original guest remains',async()=>{
  const former='old-address@example.test',removed='other-old-address@example.test',knownDeparted='departed@example.test';
  const hash=async(email:string)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode('meal/'+email))),
    byte=>byte.toString(16).padStart(2,'0')).join('');
  await withCalendars([former,removed,knownDeparted],async f=>{
    // A departed guest's obsolete attendee can still be on the host event while its cancellation is queued.
    f.tables.meal_calendar_events[0].departed_attendee_hashes=[await hash(knownDeparted)];
    assert.equal(await f.sync(),true);
    const expected=[...bothEmails,former,removed].sort();
    assert.deepEqual(f.emails(),expected);
    assert.equal(f.hostWrites.length,1);assert.equal(f.hostWrites[0].method,'PATCH');
    assert(f.hostWrites[0].attendees.filter(a=>[former,removed].includes(a.email)).every(a=>a.responseStatus==='accepted'));
    assert.deepEqual(f.writes.slice().sort(),['google','microsoft']);assert.equal(f.status(),'accepted');
    assert.deepEqual(f.tables.meal_calendar_invitees.map(r=>r.email).sort(),bothEmails);
    const claims=f.tables.meal_calendar_legacy_attendees;
    assert.deepEqual(claims.map(r=>r.attendee_hash).sort(),[await hash(former),await hash(removed)].sort());
    assert(claims.every(r=>r.account==='guest'&&r.meal_id==='meal'));
    for(const email of [former,removed,knownDeparted])assert(!JSON.stringify(f.tables).includes(email),'Unattributed email is read from the organizer, never stored');

    f.details.title='Edited after restoration';await f.sync();
    assert.deepEqual(f.emails(),expected);assert.equal(f.hostWrites.length,2);
    f.removeHostAttendee(removed);
    f.tables.meal_plan_members.push({meal_id:'meal',account:'new-guest',response:{}});
    f.tables.meal_calendar_profiles.push({account:'new-guest',email:'new-guest@example.test'});
    await f.sync();assert.deepEqual(f.emails(),[...bothEmails,former,'new-guest@example.test'].sort());

    await f.db.from('meal_plan_members').delete().eq('meal_id','meal').eq('account','guest');
    await f.sync();assert.deepEqual(f.emails(),['new-guest@example.test']);
    assert.deepEqual(f.tables.meal_calendar_legacy_attendees,[],'A later member cannot inherit an unidentified legacy invitation');
  });
});

Deno.test('Calendar sync retains a sticky invitee beyond the default PostgREST result limit',async()=>{
  const sticky='zzz-prior-calendar@example.test';
  await withCalendars([...bothEmails,sticky],async f=>{
    // This dinner has already had its first upgraded sync, so no legacy provider read can recover a truncated ledger.
    const event=f.tables.meal_calendar_events[0];event.payload_hash='v2:'+event.payload_hash;
    const rows=f.tables.meal_calendar_invitees;
    for(let i=0;i<1001;i++){
      rows.push({meal_id:'meal',account:'guest',email:'disconnected-'+i+'@example.test',source:'disconnected'});
    }
    rows.push({meal_id:'meal',account:'guest',email:sticky,source:'linked'});
    f.details.title='Edited dinner';
    assert.equal(await f.sync(),true);
    assert.deepEqual(f.emails(),[...bothEmails,sticky]);
    assert.equal(f.hostWrites.length,1);assert.equal(f.hostWrites[0].method,'PATCH');
    assert.equal(f.hostWrites[0].attendees.at(-1)?.responseStatus,'accepted');
  });
});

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
