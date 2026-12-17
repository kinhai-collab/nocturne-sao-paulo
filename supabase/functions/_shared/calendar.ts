import type {BusyCheck, BusyInterval} from './scheduling.ts';
import {createRemoteJWKSet,jwtVerify} from 'npm:jose@6.2.12';
import {NATIVE_ORIGIN} from './native-auth.ts';
import {APP,EMAIL,GOOGLE_SCOPE,MICROSOFT_SCOPE,Provider,CalendarItem,conflicts,normalizeGoogle,normalizeMicrosoft,eventPayload,eventEnd,isConfirmed,scheduleKey,sameSchedule} from './calendar-core.ts';
type DB=any;
const gBase='https://www.googleapis.com/calendar/v3/calendars/primary/events';
const mBase='https://graph.microsoft.com/v1.0/me/events';
const googleKeys=createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const microsoftKeys=createRemoteJWKSet(new URL('https://login.microsoftonline.com/consumers/discovery/v2.0/keys'));
const bytes=(s:string)=>new TextEncoder().encode(s);
const b64=(b:Uint8Array)=>btoa(String.fromCharCode(...b)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const unb64=(s:string)=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
export const digest=async(s:string)=>b64(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes(s))));
const random=()=>b64(crypto.getRandomValues(new Uint8Array(32)));
const appStatePrefix='app.';
function config(provider:Provider) {
  const prefix=provider==='google'?'CALENDAR_GOOGLE':'CALENDAR_MICROSOFT';
  return {client:Deno.env.get(prefix+'_CLIENT_ID'),secret:Deno.env.get(prefix+'_CLIENT_SECRET'),
    redirect:Deno.env.get('SUPABASE_URL')+'/functions/v1/calendar-callback',
    token:provider==='google'?'https://oauth2.googleapis.com/token':'https://login.microsoftonline.com/consumers/oauth2/v2.0/token',
    authorize:provider==='google'?'https://accounts.google.com/o/oauth2/v2/auth':'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize',
    scope:provider==='google'?GOOGLE_SCOPE:MICROSOFT_SCOPE};
}
async function cryptKey() {
  const raw=Deno.env.get('CALENDAR_ENCRYPTION_KEY');
  if(!raw)throw Error('Calendar connections are not configured yet.');
  return crypto.subtle.importKey('raw',unb64(raw),'AES-GCM',false,['encrypt','decrypt']);
}
async function seal(value:string,context:string) {
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:bytes(context)},await cryptKey(),bytes(value));
  return b64(iv)+'.'+b64(new Uint8Array(cipher));
}
async function open(value:string,context:string) {
  const [iv,cipher]=value.split('.');
  return new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:unb64(iv),additionalData:bytes(context)},await cryptKey(),unb64(cipher)));
}
export async function checked(query:any) {const {data,error}=await query;if(error)throw Error('Calendar storage is temporarily unavailable.');return data;}
export async function canonicalAccount(db:DB,actor:string,microsoft:boolean) {
  if(!microsoft)return actor;
  const link=await checked(db.from('meal_microsoft_links').select('google_sub').eq('microsoft_sub',actor).maybeSingle());
  return link?.google_sub||'microsoft:'+actor;
}
export async function saveCalendarEmail(db:DB,actor:string,email:unknown) {
  if(typeof email==='string'&&EMAIL.test(email))await checked(db.from('meal_calendar_profiles').upsert({account:actor,email:email.toLowerCase()},{onConflict:'account'}));
}
export async function calendarStatus(db:DB,actor:string) {
  const rows=await checked(db.from('meal_calendar_connections').select('provider,email,status').eq('account',actor));
  const profile=await checked(db.from('meal_calendar_profiles').select('preferred_provider,email').eq('account',actor).maybeSingle());
  return {connections:rows,preferredProvider:profile?.preferred_provider||rows[0]?.provider||null,
    email:profile?.email||null,available:Object.fromEntries((['google','microsoft'] as Provider[]).map(p=>[p,Boolean(config(p).client&&config(p).secret&&Deno.env.get('CALENDAR_ENCRYPTION_KEY'))]))};
}
export async function startConnection(db:DB,actor:string,input:any,origin:string|null) {
  const provider=input.provider as Provider;
  if(!['google','microsoft'].includes(provider))throw Error('Choose Google or Outlook.');
  const c=config(provider);
  if(!c.client||!c.secret)throw Error('This calendar connection is not configured yet.');
  const appReturn=input.returnTo==='app' && origin===NATIVE_ORIGIN;
  const state=(appReturn?appStatePrefix:'')+random(),verifier=random(),nonce=random();
  const hash=await digest(state);
  await checked(db.from('meal_calendar_oauth_states').insert({state_hash:hash,account:actor,provider,
    verifier_cipher:await seal(verifier,'oauth:'+hash),nonce,theme:input.theme==='after-hours'?'after-hours':'supper-club',
    meal_id:typeof input.id==='string'&&/^[\da-f-]{36}$/.test(input.id)?input.id:null,expires_at:new Date(Date.now()+600000).toISOString()}));
  await db.from('meal_calendar_oauth_states').delete().lt('expires_at',new Date().toISOString());
  const url=new URL(c.authorize);
  Object.entries({client_id:c.client,redirect_uri:c.redirect,response_type:'code',scope:c.scope,state,nonce,
    code_challenge:await digest(verifier),code_challenge_method:'S256',prompt:provider==='google'?'consent select_account':'select_account',
    ...(provider==='google'?{access_type:'offline'}:{})}).forEach(([k,v])=>url.searchParams.set(k,v));
  return {url:url.href};
}
function calendarReturnUrl(state:{theme:string;meal_id:string|null},app:boolean) {
  if(app) {
    const dest=new URL('enkai://calendar');
    dest.searchParams.set('calendar','failed');
    if(state.meal_id && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(state.meal_id))dest.searchParams.set('meal',state.meal_id);
    else dest.searchParams.set('view','settings');
    dest.searchParams.set('theme',state.theme==='after-hours'?'after-hours':'supper-club');
    return dest;
  }
  const dest=new URL('planner.html',APP);dest.searchParams.set('theme',state.theme);
  if(state.meal_id)dest.hash='meal='+state.meal_id;else dest.searchParams.set('view','settings');
  dest.searchParams.set('calendar','failed');
  return dest;
}
export async function finishConnection(db:DB,url:URL) {
  const raw=url.searchParams.get('state');
  const app=raw?.startsWith(appStatePrefix)===true;
  const fallback=app?'enkai://calendar?calendar=failed&view=settings':
    new URL('planner.html?view=settings&calendar=failed',APP).href;
  if(!raw||raw.length>200)return fallback;
  const hash=await digest(raw);
  let state;
  try {
    const rows=await checked(db.from('meal_calendar_oauth_states').delete().eq('state_hash',hash).gt('expires_at',new Date().toISOString()).select());
    state=rows[0];
  }catch {return fallback;}
  if(!state)return fallback;
  // Only a consumed, unexpired state can supply meal and theme context.
  const dest=calendarReturnUrl(state,app);
  if(url.searchParams.has('error')) {dest.searchParams.set('calendar','cancelled');return dest.href;}
  let stage='token_exchange';
  try {
    const c=config(state.provider);
    const res=await fetch(c.token,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({client_id:c.client!,client_secret:c.secret!,redirect_uri:c.redirect,grant_type:'authorization_code',
        code:url.searchParams.get('code')||'',code_verifier:await open(state.verifier_cipher,'oauth:'+hash)}),signal:AbortSignal.timeout(15000)});
    const tokens=await res.json();if(!res.ok||!tokens.id_token||!tokens.refresh_token)throw Error('Calendar authorization incomplete');
    stage='identity_verification';
    const google=state.provider==='google';
    const {payload}=await jwtVerify(tokens.id_token,google?googleKeys:microsoftKeys,{
      audience:c.client,issuer:google?['https://accounts.google.com','accounts.google.com']:'https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0',algorithms:['RS256'],requiredClaims:['sub','exp','iat']});
    if(payload.nonce!==state.nonce)throw Error('Invalid authorization');
    stage='permission_verification';
    const scopes=String(tokens.scope||'');
    if(google?!scopes.split(' ').includes('https://www.googleapis.com/auth/calendar.events'):!scopes.toLowerCase().includes('calendars.readwrite'))throw Error('Calendar permission was not granted');
    let email=payload.email,subject=String(payload.sub);
    if(google&&payload.email_verified!==true)throw Error('Email not verified');
    if(!google) {
      stage='calendar_owner';
      const profile=await fetch('https://graph.microsoft.com/v1.0/me/calendar?$select=id,owner',{headers:{Authorization:'Bearer '+tokens.access_token,Accept:'application/json'},signal:AbortSignal.timeout(30000)});
      if(!profile.ok){
        stage='calendar_owner_http_'+profile.status;
        const detail=await profile.json().catch(()=>null);
        const code=detail?.error?.code;
        if(typeof code==='string'&&/^[A-Za-z_]{2,64}$/.test(code))stage+='_'+code;
        const requestId=profile.headers.get('request-id');
        if(requestId&&/^[a-f\d-]{36}$/i.test(requestId))console.warn('Calendar provider request',requestId);
        throw Error('Cannot read calendar account');
      }
      stage='mailbox_address';
      // The default calendar supplies the address actually used for invitations.
      // The verified ID token supplies stable identity; aliases are not user IDs.
      const calendar=await profile.json();email=calendar.owner?.address;subject=String(payload.oid||payload.sub);
    }
    if(typeof email!=='string'||!EMAIL.test(email))throw Error('Calendar account has no email');
    stage='connection_storage';
    const existing=await checked(db.from('meal_calendar_connections').select('subject').eq('account',state.account).eq('provider',state.provider).maybeSingle());
    if(existing&&existing.subject!==subject)throw Error('Disconnect the previous calendar before switching accounts');
    // The subject is authenticated by the provider. Uniqueness prevents linking
    // one mailbox to two separate Enkai accounts.
    await checked(db.from('meal_calendar_connections').upsert({account:state.account,provider:state.provider,subject,email:email.toLowerCase(),
      refresh_cipher:await seal(tokens.refresh_token,state.provider+':'+subject),scopes,status:'connected'},{onConflict:'account,provider'}));
    await saveCalendarEmail(db,state.account,email);
    stage='queue_sync';
    await enqueueAccount(db,state.account);
    dest.searchParams.set('calendar','connected');
  }catch(error) {
    // Fixed stage labels aid deployment diagnosis without exposing tokens,
    // authorization codes, account identifiers, or provider error payloads.
    const kind=error instanceof Error&&['AbortError','TimeoutError','TypeError'].includes(error.name)?error.name:'Error';
    console.warn('Calendar connection failed',state.provider,stage,kind);
    if(/_http_5\d\d/.test(stage)||['AbortError','TimeoutError'].includes(kind))dest.searchParams.set('calendar','unavailable');
  }
  return dest.href;
}
async function accessToken(db:DB,c:any) {
  if(c.status!=='connected')throw Error('Reconnect your calendar.');
  const cfg=config(c.provider);
  const res=await fetch(cfg.token,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({grant_type:'refresh_token',client_id:cfg.client!,client_secret:cfg.secret!,refresh_token:await open(c.refresh_cipher,c.provider+':'+c.subject)}),signal:AbortSignal.timeout(12000)});
  const data=await res.json();
  if(!res.ok||!data.access_token) {
    if(data.error==='invalid_grant')await checked(db.from('meal_calendar_connections').update({status:'reconnect'}).eq('account',c.account).eq('provider',c.provider));
    throw Error('Calendar could not be reached. Reconnect if this continues.');
  }
  if(data.refresh_token)await checked(db.from('meal_calendar_connections').update({refresh_cipher:await seal(data.refresh_token,c.provider+':'+c.subject)}).eq('account',c.account).eq('provider',c.provider));
  return data.access_token;
}
export class ProviderError extends Error { constructor(public status:number) {super('Calendar provider request failed');} }
export async function providerFetch(token:string,url:string,method='GET',body?:any) {
  const response=await fetch(url,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Prefer:'outlook.timezone="UTC", IdType="ImmutableId"'},
    ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(12000)});
  if(!response.ok)throw new ProviderError(response.status);
  return response.status===204||response.status===202?{}:await response.json();
}
export async function eventsInRange(c:any,token:string,start:string,end:string,zone='UTC'):Promise<CalendarItem[]> {
  let url=new URL(c.provider==='google'?gBase:'https://graph.microsoft.com/v1.0/me/calendarView');
  if(c.provider==='google') {url.search=new URLSearchParams({timeMin:start,timeMax:end,singleEvents:'true',maxResults:'2500',fields:'nextPageToken,timeZone,items(id,iCalUID,start,end,status,transparency,eventType,attendees(self,responseStatus))'}).toString();}
  else url.search=new URLSearchParams({startDateTime:start,endDateTime:end,'$top':'1000','$select':'id,iCalUId,start,end,isCancelled,showAs,responseStatus'}).toString();
  const all:CalendarItem[]=[];
  for(let page=0;page<20;page++) {
    // Keep the mask even if a provider's continuation link omits its select.
    if(c.provider==='microsoft')url.searchParams.set('$select','id,iCalUId,start,end,isCancelled,showAs,responseStatus');
    const data=await providerFetch(token,url.href);
    const items=c.provider==='google'?data.items:data.value;
    if(!Array.isArray(items))throw Error('Incomplete calendar range');
    for(const item of items) {
      if(!item.start||!item.end) {
        if(item.status==='cancelled'||item.isCancelled)continue;
        throw Error('Incomplete calendar event');
      }
      const event=c.provider==='google'?normalizeGoogle(item,data.timeZone||zone):normalizeMicrosoft(item);
      if(event) {
        if(!Number.isFinite(Date.parse(event.start))||!(Date.parse(event.end)>Date.parse(event.start)))throw Error('Incomplete calendar interval');
        all.push(event);
      }
    }
    if(c.provider==='google'&&data.nextPageToken)url.searchParams.set('pageToken',data.nextPageToken);
    else if(c.provider==='microsoft'&&data['@odata.nextLink']) {
      const next=new URL(data['@odata.nextLink']);if(next.origin!=='https://graph.microsoft.com')throw Error('Invalid calendar page');url=next;
    }else return all;
  }
  throw Error('Calendar range contains too many events to check completely.');
}
export async function checkConflicts(db:DB,actor:string,meal:any) {
  if(meal.details.cancelled || (meal.details.selectedTime && meal.details.restaurant && Date.parse(meal.details.selectedTime)+meal.details.duration*60000<=Date.now()))return {status:'unavailable',options:[]};
  const connections=await checked(db.from('meal_calendar_connections').select('*').eq('account',actor));
  const times=meal.details.selectedTime?[meal.details.selectedTime]:meal.details.times;
  const own=await checked(db.from('meal_calendar_events').select('ical_uid').eq('meal_id',meal.id).maybeSingle());
  if(!connections.length)return {status:'not_connected',options:[]};
  const results=times.map((time:string)=>({time,conflicts:[] as any[],checked:0}));
  let failed=0;
  for(const c of connections) {
    try {
      const token=await accessToken(db,c);
      // Query only the proposed days, not every day between distant poll options.
      const ranges=new Map<string,CalendarItem[]>();
      for(const result of results) {
        const key=result.time.slice(0,10);
        if(!ranges.has(key))ranges.set(key,await eventsInRange(c,token,key+'T00:00:00.000Z',new Date(Math.max(Date.parse(key+'T00:00:00Z')+2*86400000,Date.parse(result.time)+meal.details.duration*60000)).toISOString(),meal.details.timeZone||'UTC'));
        result.conflicts.push(...conflicts(ranges.get(key)!,result.time,meal.details.duration,own?.ical_uid).map(e=>({title:'Busy',start:e.start,end:e.end,tentative:e.tentative,provider:c.provider})));
        result.checked++;
      }
    }catch {failed++;}
  }
  return {status:failed?'incomplete':'checked',checkedAt:new Date().toISOString(),options:results};
}
// The closure belongs to one account. No range cache survives a delegate call.
export async function schedulingBusyCheck(db:DB,account:string,mealId:string):Promise<BusyCheck|null> {
  try {
    const connections=await checked(db.from('meal_calendar_connections').select('*').eq('account',account));
    if(!connections.length)return null;
    const own=await checked(db.from('meal_calendar_events').select('ical_uid').eq('meal_id',mealId).maybeSingle());
    return async candidates=>{
      try {
        const busy:BusyInterval[]=[];
        for(const c of connections) {
          const token=await accessToken(db,c);
          for(const candidate of candidates) {
            const end=new Date(Date.parse(candidate.start)+candidate.durationMinutes*60000).toISOString();
            const events=await eventsInRange(c,token,candidate.start,end,candidate.timeZone);
            busy.push(...conflicts(events,candidate.start,candidate.durationMinutes,own?.ical_uid).map(e=>({start:e.start,end:e.end})));
          }
        }
        return busy;
      }catch{return 'incomplete';}
    };
  }catch{return async()=> 'incomplete';}
}
export async function enqueueAccount(db:DB,actor:string) {
  await checked(db.rpc('meal_calendar_enqueue_account',{actor}));
}

type Invitee = {meal_id:string; account:string; email:string; source:string};
const emailOf=(value:unknown)=>typeof value==='string'&&EMAIL.test(value)?value.toLowerCase():'';
async function organizerEvent(token:string,target:string) {
  const event=await providerFetch(token,target);
  if(event?.attendeesOmitted||event?.['attendees@odata.nextLink'])throw Error('Incomplete organizer attendee list');
  return event;
}
function attendeeEmails(event:any,provider:Provider):Set<string> {
  return new Set((event?.attendees||[]).map((a:any)=>emailOf(provider==='google'?a.email:a.emailAddress?.address)).filter(Boolean));
}

// A truncated PostgREST page must never become the organizer's attendee list.
async function rosterRows(db:DB,id:string,table:string,columns:string,tieBreaker?:string) {
  const rows:any[]=[];
  for(;;) {
    let q=db.from(table).select(columns).eq('meal_id',id).order('account');
    if(tieBreaker)q=q.order(tieBreaker);
    const page=await checked(q.range(rows.length,rows.length+999));
    rows.push(...page);
    if(page.length<1000)return rows;
  }
}
async function readDinnerRoster(db:DB,id:string,owner:string) {
  const members=(await rosterRows(db,id,'meal_plan_members','account,response')).filter(m=>m.account!==owner&&!m.account.startsWith('deleted:'));
  const connections:any[]=[],profiles:any[]=[];
  for(let i=0;i<members.length;i+=100) {
    const accounts=members.slice(i,i+100).map(m=>m.account);
    connections.push(...await checked(db.from('meal_calendar_connections').select('*').in('account',accounts)));
    profiles.push(...await checked(db.from('meal_calendar_profiles').select('account,email').in('account',accounts)));
  }
  // Read history after the live addresses. A concurrent sign-in either leaves
  // the old profile visible above or has staged its old address in the ledger.
  const stored:Invitee[]=await rosterRows(db,id,'meal_calendar_invitees','account,email,source','email');
  const legacy:{account:string;attendee_hash:string}[]=await rosterRows(db,id,'meal_calendar_legacy_attendees','account,attendee_hash','attendee_hash');
  return {members,connections,profiles,stored,legacy};
}
type DinnerRoster=Awaited<ReturnType<typeof readDinnerRoster>>;

async function dinnerGuests(db:DB,id:string,ownerEmails:Set<string>,roster:DinnerRoster,hosted:Set<string>) {
  const {members,connections,profiles,stored}=roster;
  const additions:Invitee[]=[];
  for(const member of members) {
    const current=new Map<string,string>();
    const cs=connections.filter((c:any)=>c.account===member.account);
    for(const c of cs.sort((a:any,b:any)=>a.provider.localeCompare(b.provider)))current.set(emailOf(c.email),c.provider);
    const profile=emailOf(profiles.find((p:any)=>p.account===member.account)?.email);
    // An existing invitation can predate a connection. Remember that fallback
    // even when this guest now has a connected calendar at a different address.
    if(!current.has(profile)&&(!cs.length||hosted.has(profile)))current.set(profile,'profile');
    for(const row of stored.filter(r=>r.account===member.account)) {
      if(row.source==='legacy_candidate') {
        // A profile or connection may have changed before the first sync.
        // Only its presence on the organizer's event proves a past invite.
        const source=hosted.has(row.email)?'linked':current.get(row.email);
        const table=db.from('meal_calendar_invitees');
        await checked((source?table.update({source}):table.delete()).eq('meal_id',id)
          .eq('account',row.account).eq('email',row.email).eq('source','legacy_candidate'));
      }
      current.delete(row.email);
    }
    for(const [email,source] of current) {
      if(email&&!ownerEmails.has(email))additions.push({meal_id:id,account:member.account,email,source});
    }
  }
  // Record the intended recipients before the external write. A lost provider
  // response can then be retried without losing their identity or provenance.
  if(additions.length)await checked(db.from('meal_calendar_invitees').upsert(additions,
    {onConflict:'meal_id,account,email',ignoreDuplicates:true}));
  const rows:Invitee[]=additions.length||stored.some(r=>r.source==='legacy_candidate')
    ?await rosterRows(db,id,'meal_calendar_invitees','account,email,source','email'):stored;
  const guests=members.map((member:any)=>{
    const emails=rows.filter(r=>r.account===member.account&&r.source!=='disconnected'&&r.source!=='legacy_candidate'&&!ownerEmails.has(r.email))
      .map(r=>r.email).sort();
    const cs=connections.filter((c:any)=>c.account===member.account&&emails.includes(emailOf(c.email)))
      .sort((a:any,b:any)=>a.provider.localeCompare(b.provider));
    return {...member,emails,connections:cs};
  });
  return {guests,known:new Set(rows.map(r=>r.email))};
}

// The old payload stored no account for an attendee. If even the profile has
// since vanished, preserve the attendee *on that event only*. Plan-scoped
// fingerprints let a host remove it externally and never expose its address
// as an RSVP destination or assign it to an arbitrary guest.
async function retainedLegacyEmails(db:DB,id:string,roster:DinnerRoster,hosted:Set<string>,known:Set<string>,
    bootstrap:boolean,departed:string[]) {
  if(!bootstrap&&!roster.legacy.length)return [];
  const remaining=new Set(roster.members.map((m:any)=>m.account));
  const previous=new Set(roster.legacy.filter(r=>remaining.has(r.account)).map(r=>r.attendee_hash));
  const retained=new Map<string,string>();
  for(const email of hosted) {
    if(known.has(email))continue;
    const bytesHash=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes(id+'/'+email)));
    const hash=Array.from(bytesHash,b=>b.toString(16).padStart(2,'0')).join('');
    if(!departed.includes(hash)&&(previous.has(hash)||(bootstrap&&remaining.size)))retained.set(hash,email);
  }
  // With multiple possible original owners, keep the address while any of
  // them remains. A guest who joins later never acquires that history.
  const additions=[...retained.keys()].filter(h=>!previous.has(h)).flatMap(attendee_hash=>
    [...remaining].map(account=>({meal_id:id,account,attendee_hash})));
  if(additions.length)await checked(db.from('meal_calendar_legacy_attendees').upsert(additions,
    {onConflict:'meal_id,account,attendee_hash',ignoreDuplicates:true}));
  const retired=[...previous].filter(h=>!retained.has(h));
  for(let i=0;i<retired.length;i+=50)await checked(db.from('meal_calendar_legacy_attendees').delete().eq('meal_id',id).in('attendee_hash',retired.slice(i,i+50)));
  return [...retained.values()];
}

export async function syncDinner(db:DB,id:string,deadline=Date.now()+90000) {
  const plan=await checked(db.from('meal_plans').select('*').eq('id',id).maybeSingle());if(!plan)return true;
  const d=plan.details;
  if(d.hostRemoved===true)return true;
  let record=await checked(db.from('meal_calendar_events').select('*').eq('meal_id',id).maybeSingle());
  if(!d.calendarEnabled&&!record)return true;
  if((!d.selectedTime||!d.restaurant)&&!record?.event_id)return true;
  const ownerConnections=await checked(db.from('meal_calendar_connections').select('*').eq('account',plan.owner));
  const profile=await checked(db.from('meal_calendar_profiles').select('*').eq('account',plan.owner).maybeSingle());
  const owner=record?ownerConnections.find((c:any)=>c.provider===record.provider&&emailOf(c.email)===emailOf(record.email)):
    ownerConnections.find((c:any)=>c.provider===profile?.preferred_provider)||ownerConnections[0];
  if(!owner||owner.status!=='connected') {
    if(record)await checked(db.from('meal_calendar_events').update({status:'reconnect_host'}).eq('meal_id',id));
    // Connecting/reconnecting explicitly requeues the account's dinners.
    return true;
  }
  if(!record)record=await checked(db.from('meal_calendar_events').insert({meal_id:id,account:plan.owner,provider:owner.provider,email:owner.email}).select().single());
  const token=await accessToken(db,owner);
  if(d.cancelled||!d.calendarEnabled||!d.selectedTime||!d.restaurant) {
    if(record.event_id&&record.status!=='cancelled') {
      try {await providerFetch(token,(owner.provider==='google'?gBase:mBase)+'/'+encodeURIComponent(record.event_id)+(owner.provider==='google'?'?sendUpdates=all':''),'DELETE');}
      catch(e) {if(!(e instanceof ProviderError&&[404,410].includes(e.status)))throw e;}
      await checked(db.from('meal_calendar_events').update({status:'cancelled',updated_at:new Date().toISOString()}).eq('meal_id',id));
    }
    return true;
  }
  if(!d.timeZone||!Number.isFinite(Date.parse(d.selectedTime)))return false;
  if(record.status==='cancelled') {
    record=await checked(db.from('meal_calendar_events').update({event_key:crypto.randomUUID(),event_id:null,ical_uid:null,payload_hash:null,status:'pending'}).eq('meal_id',id).select().single());
  }
  const base=owner.provider==='google'?gBase:mBase;
  const target=base+'/'+encodeURIComponent(record.event_id);
  const roster=await readDinnerRoster(db,id,plan.owner);
  // A versioned payload hash marks completion of the initial provider read,
  // including dinners whose legacy payload already contains every address.
  const bootstrap=Boolean(record.event_id&&!record.payload_hash?.startsWith('v2:'));
  const inspectRoster=record.event_id&&(bootstrap||roster.legacy.length||roster.stored.some(r=>r.source==='legacy_candidate'));
  let event=inspectRoster?await organizerEvent(token,target):null;
  const hosted=attendeeEmails(event,owner.provider);
  const ownerEmails=new Set<string>(ownerConnections.map((c:any)=>emailOf(c.email)));
  const {guests,known}=await dinnerGuests(db,id,ownerEmails,roster,hosted);
  // A departure can commit between the initial event read and the roster read.
  const hints=bootstrap?await checked(db.from('meal_calendar_events').select('departed_attendee_hashes').eq('meal_id',id).single()):null;
  const legacyEmails=await retainedLegacyEmails(db,id,roster,hosted,new Set([...ownerEmails,...known]),bootstrap,hints?.departed_attendee_hashes||[]);
  // Keep declined invitees on the same event so a later change can update their RSVP.
  const emails=guests.flatMap((g:any)=>g.emails).concat(legacyEmails);
  const body=eventPayload(owner.provider,id,d,emails);
  const legacyHash=await digest(JSON.stringify(body));
  const hash='v2:'+legacyHash;
  if(!record.event_id) {
    let recovered=false;
    if(owner.provider==='google') {
      const key='e'+record.event_key.replaceAll('-','');
      try {event=await providerFetch(token,gBase+'?sendUpdates=all','POST',{...body,id:key});}
      catch(e) {if(e instanceof ProviderError&&e.status===409){event=await providerFetch(token,gBase+'/'+key);recovered=true;}else throw e;}
    }else {
      // transactionId plus an explicit lookup protects retries after an interrupted create.
      const prop="String {d944b9ef-1f61-4c05-a4ed-32de2129cbe4} Name EnkaiMeal";
      const lookup=new URL(mBase);lookup.searchParams.set('$filter',`singleValueExtendedProperties/Any(ep: ep/id eq '${prop}' and ep/value eq '${id}')`);
      const found=await providerFetch(token,lookup.href);
      recovered=Boolean(found.value?.[0]);
      event=found.value?.[0]||await providerFetch(token,mBase,'POST',{...body,transactionId:record.event_key});
    }
    // A recovered create may predate edits made while its response was lost.
    // Save its identity first, then reconcile the current plan before accepting.
    record=await checked(db.from('meal_calendar_events').update({event_id:event.id,ical_uid:event.iCalUID||event.iCalUId,payload_hash:recovered?null:hash,schedule:recovered?null:scheduleKey(d),status:'sent',updated_at:new Date().toISOString()}).eq('meal_id',id).select().single());
    if(recovered)return syncDinner(db,id,deadline);
  }
  const rosterMatches=hosted.size===new Set(emails).size&&emails.every((email:string)=>hosted.has(email));
  if(record.payload_hash!==hash||inspectRoster&&!rosterMatches) {
    // Never overwrite existing guest acceptance during an ordinary title/location edit.
    if(record.payload_hash!==legacyHash||!rosterMatches) {
      event??=await organizerEvent(token,target);
      const item=owner.provider==='google'?normalizeGoogle(event,'UTC'):normalizeMicrosoft(event);
      const unchanged=record.schedule?sameSchedule(record.schedule,scheduleKey(d)):
        item&&Date.parse(item.start)===Date.parse(d.selectedTime)&&Date.parse(item.end)===Date.parse(eventEnd(d));
      for(const a of (body as any).attendees) {
        if(owner.provider==='google') {
          const previous=event.attendees?.find((x:any)=>emailOf(x.email)===a.email);
          if(!unchanged)a.responseStatus='needsAction';
          else if(previous?.responseStatus)a.responseStatus=previous.responseStatus;
        }else if(unchanged) {
          const previous=event.attendees?.find((x:any)=>emailOf(x.emailAddress?.address)===a.emailAddress.address);
          if(previous?.status)a.status=previous.status;
        }
      }
      await providerFetch(token,target+(owner.provider==='google'?'?sendUpdates=all':''),'PATCH',body);
    }
    await checked(db.from('meal_calendar_events').update({payload_hash:hash,schedule:scheduleKey(d),status:'sent',
      ...(bootstrap?{departed_attendee_hashes:[]}:{}),updated_at:new Date().toISOString()}).eq('meal_id',id));
  }
  return syncGuestReplies({db,plan,record,owner,hostToken:token},guests,deadline);
}

type ReplyContext={db:DB;plan:any;record:any;owner:any;hostToken:string};
type CopyReceipt={email:string;intent_hash:string;event_id:string|null;verified:boolean;legacy_event_id?:string};
type DesiredReply='accepted'|'tentative'|'declined';
type CopyStatus=DesiredReply|'pending'|'reconnect'|'restore_in_email'|'changed_in_calendar';

function matchesReplySlot(provider:Provider,event:any,ctx:ReplyContext) {
  const item=provider==='google'?normalizeGoogle(event,'UTC'):normalizeMicrosoft(event);
  const d=ctx.plan.details;
  return Boolean(item&&item.uid===ctx.record.ical_uid&&Date.parse(item.start)===Date.parse(d.selectedTime)&&Date.parse(item.end)===Date.parse(eventEnd(d)));
}
function googleAttendee(event:any,email:string) {
  return event.attendees?.find((a:any)=>a.self)||event.attendees?.find((a:any)=>a.email?.toLowerCase()===email);
}
function copyResponse(provider:Provider,event:any,email:string) {
  if(provider==='google')return googleAttendee(event,email)?.responseStatus;
  return ({accepted:'accepted',tentativelyAccepted:'tentative',declined:'declined'} as Record<string,string>)[event.responseStatus?.response];
}
async function hostDeclined(ctx:ReplyContext,email:string) {
  const {owner,record,hostToken}=ctx;
  const event=await organizerEvent(hostToken,(owner.provider==='google'?gBase:mBase)+'/'+encodeURIComponent(record.event_id));
  if(!matchesReplySlot(owner.provider,event,ctx))return false;
  return owner.provider==='google'?event.attendees?.find((a:any)=>a.email?.toLowerCase()===email)?.responseStatus==='declined':
    event.attendees?.find((a:any)=>a.emailAddress?.address?.toLowerCase()===email)?.status?.response==='declined';
}
async function readCopy(token:string,base:string,id:string) {
  try {return await providerFetch(token,base+'/'+encodeURIComponent(id));}
  catch(error) {
    if(error instanceof ProviderError&&[404,410].includes(error.status))return null;
    throw error;
  }
}

// A provider event ID is meaningful only in the mailbox that supplied it.
async function syncReplyCopy(ctx:ReplyContext,guest:any,c:any,desired:DesiredReply,copy:CopyReceipt):Promise<CopyStatus|'stale'> {
  const {db,plan,record}=ctx;
  const token=await accessToken(db,c);
  const base=c.provider==='google'?gBase:mBase;
  let event:any;
  if(copy.event_id)event=await readCopy(token,base,copy.event_id);
  else {
    const url=new URL(base);
    if(c.provider==='google')url.searchParams.set('iCalUID',record.ical_uid);
    else url.searchParams.set('$filter',"iCalUId eq '"+record.ical_uid.replaceAll("'","''")+"'");
    const result=await providerFetch(token,url.href);
    const items=c.provider==='google'?result.items:result.value;
    if(!Array.isArray(items))throw Error('Incomplete invitation lookup');
    event=items.find((item:any)=>matchesReplySlot(c.provider,item,ctx))||items.find((item:any)=>item.status!=='cancelled'&&!item.isCancelled);
    if(copy.legacy_event_id&&event&&matchesReplySlot(c.provider,event,ctx)) {
      // Only an independent UID lookup can bind a legacy ID to this mailbox.
      // Protect an explicit external RSVP on that previously verified copy.
      const response=copyResponse(c.provider,event,copy.email);
      if(event.id===copy.legacy_event_id&&['accepted','tentative','declined'].includes(response)&&response!==desired) {
        copy.event_id=event.id;
        copy.verified=true;
      }
      delete copy.legacy_event_id;
    }
  }
  const observed=(item:any)=>item&&matchesReplySlot(c.provider,item,ctx)&&copyResponse(c.provider,item,copy.email)===desired;
  if(observed(event)) {
    copy.event_id=event.id;
    copy.verified=true;
    return desired;
  }
  if(!event&&(desired==='declined'||c.provider==='microsoft'&&!copy.verified)&&await hostDeclined(ctx,copy.email)) {
    // Outlook can remove a declined copy. Only the organizer's receipt for this
    // mailbox and this slot can confirm that decline after the copy disappears.
    if(desired==='declined') {copy.verified=true;return desired;}
    if(!copy.verified)return 'restore_in_email';
  }
  if(copy.verified)return 'changed_in_calendar';
  // An acknowledged write still awaiting read-back must never be submitted twice.
  if(copy.event_id||!event||!matchesReplySlot(c.provider,event,ctx))return 'pending';

  const latest=await checked(db.from('meal_plans').select('details').eq('id',plan.id).single());
  const member=await checked(db.from('meal_plan_members').select('response').eq('meal_id',plan.id).eq('account',guest.account).single());
  if(latest.details.cancelled||!latest.details.calendarEnabled||!sameSchedule(scheduleKey(latest.details),scheduleKey(plan.details))||!sameSchedule(member.response,guest.response))return 'stale';
  const live=await checked(db.from('meal_calendar_connections').select('subject,email,status').eq('account',guest.account).eq('provider',c.provider).maybeSingle());
  if(live?.status!=='connected'||live.subject!==c.subject||emailOf(live.email)!==copy.email)return 'stale';
  if(c.provider==='google') {
    const self=googleAttendee(event,copy.email);
    if(!self)throw Error('Attendee not found');
    await providerFetch(token,base+'/'+encodeURIComponent(event.id)+'?sendUpdates=all','PATCH',
      {attendeesOmitted:true,attendees:[{email:self.email,responseStatus:desired}]});
  } else {
    const action={accepted:'accept',tentative:'tentativelyAccept',declined:'decline'}[desired];
    await providerFetch(token,base+'/'+encodeURIComponent(event.id)+'/'+action,'POST',{sendResponse:true,comment:'Response confirmed in Enkai.'});
  }
  // A 202 acknowledges the write. Keep its ID for read-only retries until the
  // copy (or the organizer's receipt of a removed decline) proves the response.
  copy.event_id=event.id;
  const current=await readCopy(token,base,event.id);
  copy.verified=Boolean(observed(current)||(!current&&desired==='declined'&&await hostDeclined(ctx,copy.email)));
  return copy.verified?desired:'pending';
}

async function syncGuestReplies(ctx:ReplyContext,guests:any[],deadline:number) {
  const {db,plan,record}=ctx;
  const replies=await rosterRows(db,plan.id,'meal_calendar_replies','*');
  const byAccount=new Map<string,any>(replies.map((r:any)=>[r.account,r]));
  const settled=(guest:any)=>{
    const previous=byAccount.get(guest.account);
    return ['accepted','tentative','declined','changed_in_calendar'].includes(previous?.status)&&guest.connections.every((c:any)=>{
      const copy=previous.calendar_copies?.[c.provider];
      return copy?.verified&&copy.email===c.email.toLowerCase();
    });
  };
  // A mixed result can already be accepted in the UI while a second mailbox
  // is still awaiting delivery. Process unfinished guests before routine checks.
  guests.sort((a,b)=>Number(settled(a))-Number(settled(b)));
  let complete=true;
  for(const guest of guests) {
    if(Date.now()>deadline)return false;
    if(!guest.emails.length) {
      if(byAccount.has(guest.account))await checked(db.from('meal_calendar_replies').delete().eq('meal_id',plan.id).eq('account',guest.account));
      continue;
    }
    const vote=guest.response,connections=guest.connections;
    const desired=isConfirmed(plan.details,vote)?({going:'accepted',maybe:'tentative',declined:'declined'} as Record<string,DesiredReply>)[vote.attendance]:null;
    const key={meal_id:plan.id,account:guest.account};
    if(!connections.length||!desired) {
      await checked(db.from('meal_calendar_replies').upsert({...key,provider:connections[0]?.provider||'email',event_id:null,
        status:connections.length?'needs_confirmation':'accept_in_email',desired_hash:null,calendar_copies:{}},{onConflict:'meal_id,account'}));
      continue;
    }
    const intent=await digest(JSON.stringify([record.ical_uid,scheduleKey(plan.details),desired]));
    const desiredHash=await digest(JSON.stringify([intent,guest.emails]));
    const previous=byAccount.get(guest.account);
    // Legacy hashes covered one mailbox and their event_id could belong to a
    // different provider. Those rows have no per-copy receipt: discover by UID
    // afresh, including for a legacy changed_in_calendar. When the address set
    // changes, keep verified receipts for the same mailbox and RSVP intent.
    // An explicit app RSVP clears desired_hash to authorize a new response.
    const previousCopies=previous?.desired_hash?previous.calendar_copies||{}:{};
    const copies:Record<string,CopyReceipt>={};
    const results:{provider:Provider;status:CopyStatus}[]=[];
    for(const c of connections) {
      const email=c.email.toLowerCase();
      const prior=previousCopies[c.provider];
      const copy:CopyReceipt=prior?.email===email&&prior.intent_hash===intent?prior:{email,intent_hash:intent,event_id:null,verified:false};
      if(!prior&&previous?.event_id&&previous.provider===c.provider) {
        const oldHash=await digest(JSON.stringify([record.ical_uid,scheduleKey(plan.details),desired,c.provider,c.email]));
        // A comparison candidate survives delayed delivery. Never use it in a provider URL.
        if(previous.desired_hash===oldHash)copy.legacy_event_id=previous.event_id;
      }
      copies[c.provider]=copy;
      let status:CopyStatus|'stale'='pending';
      if(Date.now()<=deadline) {
        try {status=await syncReplyCopy(ctx,guest,c,desired,copy);}
        catch {status=c.status==='connected'?'pending':'reconnect';}
      }
      if(status==='stale')return false;
      if(status==='pending'||status==='reconnect')complete=false;
      results.push({provider:c.provider,status});
    }
    // One verified mailbox confirms the app status while other copies can
    // keep the job queued for delivery or read-back.
    const priority:CopyStatus[]=[desired,'pending','reconnect','restore_in_email','changed_in_calendar'];
    const summary=results.sort((a,b)=>priority.indexOf(a.status)-priority.indexOf(b.status))[0];
    await checked(db.from('meal_calendar_replies').upsert({...key,provider:summary.provider,status:summary.status,
      event_id:copies[summary.provider].event_id,desired_hash:desiredHash,calendar_copies:copies,updated_at:new Date().toISOString()},{onConflict:'meal_id,account'}));
  }
  return complete;
}
export async function runCalendarJobs(db:DB,target?:string,limit=3) {
  const started=Date.now();
  for(let i=0;i<limit;i++) {
    if(Date.now()-started>90000)return;
    const jobs=await checked(db.rpc('meal_calendar_claim',{target:target||null}));const job=jobs[0];if(!job)return;
    let success=false;
    try {success=await syncDinner(db,job.meal_id,started+90000);}catch {
      await db.from('meal_calendar_events').update({status:'retrying'}).eq('meal_id',job.meal_id);
    }
    const finished=await db.rpc('meal_calendar_finish',{target:job.meal_id,claim:job.lease,claimed_generation:job.generation,success});
    if(finished.error) {
      const code=String(finished.error.code||'unknown');
      console.warn('Calendar job completion failed',/^[A-Za-z0-9_]{3,32}$/.test(code)?code:'unknown');
      throw Error('Calendar job completion will retry.');
    }
    if(target)return;
  }
}
export async function calendarAction(db:DB,actor:string,input:any,origin:string|null=null) {
  if(input.action==='calendar-status')return calendarStatus(db,actor);
  if(input.action==='calendar-connect')return startConnection(db,actor,input,origin);
  if(input.action==='calendar-prefer') {
    const c=await checked(db.from('meal_calendar_connections').select('provider').eq('account',actor).eq('provider',input.provider).maybeSingle());
    if(!c)throw Error('Connect this calendar first.');
    await checked(db.from('meal_calendar_profiles').upsert({account:actor,preferred_provider:c.provider},{onConflict:'account'}));
    return calendarStatus(db,actor);
  }
  if(input.action==='calendar-disconnect') {
    // The RPC also calls the same enqueue operation as enqueueAccount, in the
    // disconnect transaction, so a lost HTTP response cannot strand the edit.
    await checked(db.rpc('meal_calendar_disconnect',{actor,target_provider:input.provider}));
    return calendarStatus(db,actor);
  }
  if(input.action==='calendar-refresh') {await enqueueAccount(db,actor);return {queued:true};}
  const p=await checked(db.from('meal_plans').select('*').eq('id',input.id).maybeSingle());
  const m=p?await checked(db.from('meal_plan_members').select('account').eq('meal_id',p.id).eq('account',actor).maybeSingle()):null;
  if(!p||(p.owner!==actor&&!m))throw Error('Open the dinner invitation first.');
  if(input.action==='calendar-conflicts')return checkConflicts(db,actor,p);
  throw Error('Unknown calendar request.');
}
