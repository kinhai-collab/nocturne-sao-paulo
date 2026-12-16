import {isAllowedOrigin,reflectOrigin,NATIVE_ORIGIN,exchangeNativeSignIn,NativeAuthError,verifyGoogleIdentity} from '../_shared/native-auth.ts';
import {timePreferences} from '../_shared/time-preferences.ts';
import {agentCheck} from '../_shared/agent-check.ts';
import {aiAction, aiDiscovery, markChosen, recordSignals} from '../_shared/ai/index.ts';
import {captureProfileIdentity, drainAvatarCleanup, profileAction, type ProfileCaptureProof} from '../_shared/profile.ts';
import type {Signal} from '../_shared/ai/index.ts';
import { createClient } from 'npm:@supabase/supabase-js@2.117.3';
import { createRemoteJWKSet, jwtVerify } from 'npm:jose@6.2.12';
import {calendarAction,canonicalAccount,saveCalendarEmail,runCalendarJobs} from '../_shared/calendar.ts';
import {selectedPlaceId,validPlaceId} from '../_shared/place-photo.ts';
import {dinnerGuideId, needsDinnerPhoto, planPhotoRestaurant, prepareDinnerList, resolveDinnerPhoto, warmDinnerPlaceIds} from '../_shared/dinner-photo.ts';
import {searchPlacePhoto} from '../_shared/search-photo.ts';
import {DIET_TAGS,validDietTerms,placesTextQuery} from '../_shared/diet-terms.ts';
declare const EdgeRuntime: { waitUntil(task: Promise<unknown>): void };

const jwks = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const microsoftAudience = 'f3b49437-bb05-4ea3-a4cb-9925ea767320';
const microsoftTenant = '9188040d-6c67-4c5b-b112-36a304b66dad';
const microsoftIssuer = 'https://login.microsoftonline.com/' + microsoftTenant + '/v2.0';
const microsoftKeys = createRemoteJWKSet(new URL('https://login.microsoftonline.com/consumers/discovery/v2.0/keys'));
const headers = {
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Authorization-Provider',
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json',
  'Vary': 'Origin',
};
const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers });
const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const text = (value: unknown, max: number) => typeof value === 'string' && value.length <= max;
const list = (value: unknown, max: number, valid: (item: string) => boolean) =>
  Array.isArray(value) && value.length <= max && new Set(value).size === value.length &&
  value.every(item => typeof item === 'string' && valid(item));
const time = (item: string) => item.length === 24 && item.endsWith('Z') &&
  Number.isFinite(Date.parse(item)) && new Date(item).toISOString() === item;
const label = (item: string) => item.trim().length > 0 && item.length <= 450;
const validTimeZone = (zone: unknown) => {
  if (typeof zone !== 'string' || !zone || zone.length > 100) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; }
  catch { return false; }
};


const displayName = (value: unknown, fallback: string) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, 100) : fallback;

async function verifyGoogle(token: string) {
  return verifyGoogleIdentity(token, (credential, options) => jwtVerify(credential, jwks, options));
}

const sessions = 'meal_remembered_sessions';
const sessionHash = async (token: string) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
};

async function createRememberedSession(actor: string, name: string, microsoft: boolean, persistent: unknown) {
  const token = 'nocturne_' + (crypto.randomUUID() + crypto.randomUUID()).replaceAll('-', '');
  const digest = await sessionHash(token);
  const { error } = await db.from(sessions).insert({
    token_hash: digest, account: actor, display_name: name, microsoft,
    expires_at: new Date(Date.now() + (persistent === false ? 1 : 30) * 86400000).toISOString(),
  });
  if (error) throw Error('Could not save your sign-in on this browser.');
  await db.from(sessions).delete().lt('expires_at', new Date().toISOString());
  return {token, digest};
}

function refreshProfileIdentity(account: string, picture: unknown, email: unknown, proof: ProfileCaptureProof) {
  const task = captureProfileIdentity(db, account, picture, email, proof);
  try {
    if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(task);
  } catch { /* A runtime closing the request can drop this best-effort refresh. */ }
}

async function nativeSignIn(input: unknown) {
  try {
    const identity = await exchangeNativeSignIn(input, {
      googleIosClientId: Deno.env.get('GOOGLE_IOS_CLIENT_ID'), fetch,
      verifyGoogle: (token, options) => jwtVerify(token, jwks, options),
      verifyMicrosoft: (token, options) => jwtVerify(token, microsoftKeys, options),
    });
    const microsoft = identity.provider === 'microsoft';
    const actor = identity.sub;
    const name = displayName(identity.name, microsoft ? 'Microsoft guest' : 'Google guest');
    const canonical = await canonicalAccount(db, actor, microsoft);
    if (identity.email) await saveCalendarEmail(db, canonical, identity.email);
    if (identity.googleSub) {
      const {data, error} = await db.rpc('meal_microsoft_action', {
        ms_sub: actor, actor_name: name, operation: 'link', payload: {}, verified_google_sub: identity.googleSub,
      });
      if (error) {
        console.error('Planner database operation failed', 'native-link', error.code);
        return reply({error: 'The meal planner could not save or load this request. Please retry.'}, 503);
      }
      if (data?.error) return reply(data, 409);
    }
    const signInEmail = identity.googleSub ? identity.googleEmail :
      !microsoft || canonical === 'microsoft:'+actor ? identity.email : undefined;
    const picture = !microsoft || identity.googleSub ? identity.picture ?? null : undefined;
    const {token, digest} = await createRememberedSession(actor, name, microsoft, identity.persistent);
    refreshProfileIdentity(identity.googleSub || canonical, picture, signInEmail, {sessionDigest: digest});
    return reply({token, provider: identity.provider});
  } catch (error) {
    return error instanceof NativeAuthError ? reply({error: error.message}, error.status)
      : reply({error: "Sign-in didn't finish. Try again."}, 401);
  }
}

async function dinnerPhoto(plan: any, attempt: unknown = 0) {
  if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 0 || attempt > 2)
    return reply({error:'Invalid photo attempt.'},400);
  try { return reply(await resolveDinnerPhoto(db, plan, Deno.env.get('GOOGLE_PLACES_API_KEY'), attempt)); }
  catch { return reply({photo:null}); }
}

async function handleRequest(req: Request): Promise<Response> {
  if (!isAllowedOrigin(req.headers.get('origin'))) return reply({ error: 'Origin not allowed.' }, 403);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (req.method !== 'POST') return reply({ error: 'Method not allowed.' }, 405);
  let input;
  try {
    // Bound bytes while reading, before parsing or verifying any identity.
    const reader = req.body?.getReader(), decoder = new TextDecoder();
    let raw = '', bytes = 0;
    if (reader) {
      while (true) {
        const {done,value} = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 512000) {
          await reader.cancel();
          return reply({ error: 'Request is too large.' }, 413);
        }
        raw += decoder.decode(value,{stream:true});
      }
    }
    raw += decoder.decode();
    input = JSON.parse(raw);
    if (!input || typeof input !== 'object' || Array.isArray(input)) return reply({error:'Invalid planner request.'},400);
    const limit = input.action === 'lists-import' ? 512000 : input.action === 'profile-upload' ? 206000 : 24000;
    if (bytes > limit) return reply({ error: 'Request is too large.' }, 413);
  } catch { return reply({ error: 'Could not read the planner request.' }, 400); }
  if (input.action === 'native-signin') {
    if (req.headers.get('origin') !== NATIVE_ORIGIN) return reply({error: 'Origin not allowed.'}, 403);
    return nativeSignIn(input);
  }
  // An unguessable invitation link reveals only the dinner summary, never membership or responses.
  if (input.action === 'preview' || input.action === 'preview-photo') {
    if (typeof input.invite !== 'string' || !uuid.test(input.invite)) return reply({ error: 'This invitation is unavailable.' }, 404);
    const { data, error } = await db.from('meal_plans').select('id,version,details').eq('invite', input.invite).maybeSingle();
    if (error) return reply({ error: 'Could not load this invitation. Please retry.' }, 503);
    if (!data) return reply({ error: 'This invitation is unavailable. Ask the host for a new link.' }, 404);
    if (input.action === 'preview-photo') return dinnerPhoto(data, input.attempt);
    const d = data.details;
    const photoRestaurant = await planPhotoRestaurant(db, data).catch(() => '');
    const guide = dinnerGuideId(photoRestaurant, d);
    return reply({ title: d.title, location: d.location, restaurant: d.restaurant, photoRestaurant,
      ...(!d.location?.trim() && guide ? {photoGuideId: guide} : {}),
      cancelled: d.cancelled === true, hasPhoto:Boolean(photoRestaurant && !guide),
      ...(d.hostRemoved === true ? {hostRemoved: true, hostName: 'Your host'} :
        {hostName: typeof d.hostName === 'string' && !d.hostName.includes('@') ? d.hostName.trim().split(/\s+/)[0] || 'Your host' : 'Your host'}) });
  }
  const credential = req.headers.get('authorization')?.match(/^Bearer ([\w.-]+)$/)?.[1];
  if (!credential || credential.length > 10000) return reply({ error: 'Sign in with Google or Microsoft to continue.' }, 401);
  const remembered = /^nocturne_[a-f0-9]{64}$/.test(credential);
  let microsoft = req.headers.get('authorization-provider') === 'microsoft';
  let tokenHash = '';
  let actor: string;
  let name: string;
  let verifiedEmail: unknown;
  let googlePicture: unknown;
  try {
    if (remembered) {
      tokenHash = await sessionHash(credential);
      const { data, error } = await db.from(sessions).select('account, display_name, microsoft')
        .eq('token_hash', tokenHash).gt('expires_at', new Date().toISOString()).maybeSingle();
      if (error) return reply({ error: 'Could not check your saved sign-in. Try again.' }, 503);
      if (!data) return reply({ error: 'Your saved sign-in expired. Sign in again.' }, 401);
      actor = data.account;
      name = data.display_name;
      microsoft = data.microsoft;
    } else if (microsoft) {
      const { payload } = await jwtVerify(credential, microsoftKeys, {
        audience: microsoftAudience, issuer: microsoftIssuer, algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp', 'iat', 'tid'],
      });
      if (payload.tid !== microsoftTenant || !payload.sub || payload.sub.length > 255) throw Error('Invalid identity');
      actor = payload.sub;
      name = displayName(payload.name, 'Microsoft guest');
      verifiedEmail = payload.email;
    } else {
      const google = await verifyGoogle(credential);
      actor = google.sub!;
      name = displayName(google.name, 'Google guest');
      verifiedEmail = google.email;
      googlePicture = google.picture ?? null;
    }
  } catch {
    return reply({ error: 'Sign-in expired or could not be verified. Sign in again.' }, 401);
  }

  try {
    if (input.action === 'delete-account') {
      if (input.confirm !== 'DELETE') return reply({error: 'Type DELETE to confirm account deletion.'}, 400);
      // The RPC resolves both provider identities inside the deletion transaction.
      // Use only the identity established above, before any profile/email writes.
      const {data, error} = await db.rpc('meal_delete_account', {
        actor, microsoft, ...(remembered ? {session_digest: tokenHash} : {}),
      });
      if (error || data?.ok !== true) {
        const code = /^(?:[0-9A-Z]{5}|PGRST\d{3})$/.test(error?.code ?? '') ? error!.code : 'UNAVAILABLE';
        console.error('Account deletion failed', code);
        return reply({error: 'Could not delete your account. Please try again.'}, 503);
      }
      if (data.avatarCleanup?.length) await drainAvatarCleanup(db, data.avatarCleanup);
      return reply({ok: true});
    }
    if (input.action === 'signout') {
      if (!remembered) return reply({ ok: true });
      const { error } = await db.from(sessions).delete().eq('token_hash', tokenHash);
      return error ? reply({ error: 'Could not revoke the saved sign-in.' }, 503) : reply({ ok: true });
    }
    const canonical = await canonicalAccount(db,actor,microsoft);
    if (input.action === 'profile-invite-handles') {
      if (!list(input.invites,50,id=>uuid.test(id))) return reply({error:'invalid_request'},400);
      const {data,error} = await db.rpc('meal_profile_invite_handles',{actor:canonical,invites:input.invites});
      return error ? reply({error:'unavailable'},503) : reply({handles:data});
    }
    if (typeof input.action === 'string' && input.action.startsWith('profile-')) {
      const result = await profileAction(db,canonical,name,input,remembered ? tokenHash : undefined);
      return reply(result,'error' in result ? 409 : 200);
    }
    if (typeof input.action === 'string' && input.action.startsWith('ai-')) {
      const result = await aiAction(db, canonical, input, {verifiedSessionDigest: remembered ? tokenHash : undefined});
      return reply(result, 'error' in result ? 409 : 200);
    }
    if (input.action === 'account-info') {
      let linked: boolean;
      if (microsoft) {
        // canonicalAccount already looked up this Microsoft subject in meal_microsoft_links.
        linked = canonical !== 'microsoft:' + actor;
      } else {
        const {data, error} = await db.from('meal_microsoft_links').select('google_sub').eq('google_sub', actor).maybeSingle();
        if (error) return reply({error: 'Could not load account information.'}, 503);
        linked = Boolean(data);
      }
      const {data: profile, error} = await db.from('meal_calendar_profiles').select('email').eq('account', canonical).maybeSingle();
      if (error) return reply({error: 'Could not load account information.'}, 503);
      const capabilities = input.includeAiCapabilities === true ? await aiDiscovery(db, canonical) : null;
      return reply({provider: microsoft ? 'microsoft' : 'google', email: profile?.email ?? null, linked,
        ...(capabilities ? {aiCapabilities: capabilities} : {})});
    }
    if (['agent-preferences-get','agent-preferences-set','agent-preferences-clear','agent-tries','agent-try-select'].includes(input.action)) {
      if(typeof input.id!=='string'||!uuid.test(input.id))return reply({error:'unavailable'},409);
      let operation=input.action, payload:Record<string,unknown>={id:input.id}, unknown:string[]=[];
      if(operation==='agent-preferences-set') {
        if(!text(input.text,200))return reply({error:'unavailable'},409);
        const parsed=timePreferences.parse(input.text);
        unknown=parsed.unknown;
        // An entirely unrecognized request never overwrites existing preferences.
        if(!parsed.constraints.length) operation='agent-preferences-get';
        else payload={...payload,text:input.text,constraints:parsed.constraints};
      }
      if(operation==='agent-try-select') {
        if(typeof input.tryId!=='string'||!uuid.test(input.tryId))return reply({error:'unavailable'},409);
        payload.tryId=input.tryId;
      }
      const {data,error}=await db.rpc('meal_social_action',{actor:canonical,actor_name:name,operation,payload});
      if(error||data?.error)return reply({error:'unavailable'},409);
      return reply({...data,...(input.action==='agent-preferences-set'?{unknown}:{})});
    }
    if (['notifications-list','notifications-count','notifications-read','notifications-read-all','notification-open'].includes(input.action)) {
      let payload:Record<string,unknown>={};
      if(input.action==='notifications-list') {
        if(input.offset!==undefined&&(!Number.isSafeInteger(input.offset)||input.offset<0||input.offset>2147483617))return reply({error:'unavailable'},409);
        payload={offset:input.offset??0};
        try {
          const {data,error}=await db.rpc('meal_notifications_list',{actor:canonical,actor_name:name,payload});
          if(!error && data != null && !data.error)return reply(data);
        } catch {
          // The legacy inbox below also works before the profile migration is applied.
        }
      } else if(input.action==='notifications-read') {
        if(!list(input.ids,30,v=>uuid.test(v)))return reply({error:'unavailable'},409);
        payload={ids:input.ids};
      } else if(input.action==='notification-open') {
        if(typeof input.id!=='string'||!uuid.test(input.id))return reply({error:'unavailable'},409);
        payload={id:input.id};
      }
      const {data,error}=await db.rpc('meal_social_action',{actor:canonical,actor_name:name,operation:input.action,payload});
      if(error)return reply({error:'The request is unavailable. Please retry.'},503);
      if(input.action==='notifications-list' && Array.isArray(data?.items)) {
        for(const item of data.items) {
          if(typeof item?.snapshot?.hostFirstName==='string' && item.snapshot.hostFirstName.includes('@')) {
            delete item.snapshot.hostFirstName;
          }
        }
      }
      return reply(data,data?.error?409:200);
    }
    if(typeof input.action==='string'&&input.action.startsWith('notification'))return reply({error:'unavailable'},409);
    if (['diet-get','diet-save','diet-remove','dinner-diets'].includes(input.action)) {
      let payload:Record<string,unknown>={};
      if(input.action==='diet-save') {
        if(!list(input.tags,9,v=>DIET_TAGS.includes(v)) || !text(input.note,200) || input.consentVersion!==1)
          return reply({error:'unavailable'},409);
        payload={tags:input.tags,note:input.note,consentVersion:1};
      } else if(input.action==='dinner-diets') {
        if(typeof input.mealId!=='string'||!uuid.test(input.mealId))return reply([]);
        payload={mealId:input.mealId};
      }
      const {data,error}=await db.rpc('meal_social_action',{actor:canonical,actor_name:name,operation:input.action,payload});
      if(error)return reply({error:'The request is unavailable. Please retry.'},503);
      return reply(data,data?.error?409:200);
    }
    if(typeof input.action==='string' && /^(diet-|dinner-diet)/.test(input.action))return reply({error:'unavailable'},409);
    if (['lists-get','list-create','list-rename','list-delete','list-save','list-remove','lists-import'].includes(input.action)) {
      const validId = (v: unknown) => typeof v === 'string' && uuid.test(v);
      const validName = (v: unknown) => text(v,60) && (v as string).trim().length>0;
      const validVersion = (v: unknown) => Number.isSafeInteger(v) && Number(v)>=1 && Number(v)<=2147483647;
      const validPlace = (p: any) => p && typeof p==='object' && !Array.isArray(p) && text(p.name,120) && p.name.trim() &&
        (p.location===undefined||text(p.location,120)) && (p.note===undefined||text(p.note,200)) &&
        (p.placeId===undefined||p.placeId===null||text(p.placeId,255));
      const projectPlace = (p: any) => ({name:p.name,location:p.location||'',note:p.note||'',...(p.placeId?{placeId:p.placeId}:{})});
      let valid=true, payload:Record<string,unknown>={};
      switch(input.action) {
        case 'lists-get': break;
        case 'list-create': valid=validName(input.name); payload={name:input.name}; break;
        case 'list-rename': case 'list-delete': case 'list-save': case 'list-remove':
          valid=validId(input.id)&&validVersion(input.version); payload={id:input.id,version:input.version};
          if(input.action==='list-rename') {valid=valid&&validName(input.name);payload.name=input.name;}
          if(input.action==='list-remove') {valid=valid&&validId(input.itemId);payload.itemId=input.itemId;}
          if(input.action==='list-save') {
            valid=valid&&!!validPlace(input.place)&&(input.itemId===undefined||validId(input.itemId));
            if(valid)payload={...payload,place:projectPlace(input.place),...(input.itemId===undefined?{}:{itemId:input.itemId}),
              ...(input.guideHeart === true ? {guideHeart:true} : {})};
            if(['sourceId','sourceVersion','sourceItemId'].some(key=>input[key]!==undefined)) {
              valid=valid&&validId(input.sourceId)&&validVersion(input.sourceVersion)&&validId(input.sourceItemId);
              payload={...payload,sourceId:input.sourceId,sourceVersion:input.sourceVersion,sourceItemId:input.sourceItemId};
            }
          }
          break;
        case 'lists-import':
          valid=validId(input.importId)&&Array.isArray(input.lists)&&input.lists.length<=20&&input.lists.every((l:any)=>
            l&&validName(l.name)&&Array.isArray(l.places)&&l.places.length<=200&&l.places.every(validPlace))&&
            Array.isArray(input.versions)&&input.versions.length<=20&&input.versions.every((v:any)=>v&&validId(v.id)&&validVersion(v.version));
          if(valid)payload={importId:input.importId,lists:input.lists.map((l:any)=>({name:l.name,places:l.places.map(projectPlace)})),
            versions:input.versions.map((v:any)=>({id:v.id,version:v.version}))};
          break;
      }
      if(!valid)return reply({error:'unavailable'},409);
      const {data,error}=await db.rpc('meal_social_action',{actor:canonical,actor_name:name,operation:input.action,payload});
      if(error)return reply({error:'The request is unavailable. Please retry.'},503);
      return reply(data,data?.error?409:200);
    }
    if (typeof input.action==='string' && /^lists?-/.test(input.action)) return reply({error:'unavailable'},409);
    // Existing guests' meal lists deliberately omit invite codes. A read-only
    // membership check lets them reopen links without silently joining visitors.
    if (input.action === 'invitation-member') {
      if (typeof input.invite !== 'string' || !uuid.test(input.invite)) return reply({error:'invalid_request'},400);
      const {data:plan,error}=await db.from('meal_plans').select('id,owner').eq('invite',input.invite).maybeSingle();
      if(error)return reply({error:'The request is unavailable. Please retry.'},503);
      if(!plan)return reply({id:null});
      if(plan.owner===canonical)return reply({id:plan.id});
      const {data:member,error:memberError}=await db.from('meal_plan_members').select('meal_id')
        .eq('meal_id',plan.id).eq('account',canonical).maybeSingle();
      if(memberError)return reply({error:'The request is unavailable. Please retry.'},503);
      return reply({id:member?plan.id:null});
    }
    const socialActions = ['connections-list','connection-remove','block','unblock','blocks-list','stop-inclusion',
      'allow-inclusion','report','groups-list','group-create','group-rename','group-delete','group-set-members',
      'invitations-list','invitation-decline','targets-list','targets-set','suggestions-list','suggestion-confirm','suggestion-dismiss',
      'suggestions-status','suggestions-opt-out','suggestions-opt-in'];
    if (socialActions.includes(input.action)) {
      const validId = (v: unknown) => typeof v === 'string' && uuid.test(v);
      const validTitle = (v: unknown) => text(v,60) && (v as string).trim().length > 0;
      const validVersion = Number.isSafeInteger(input.version) && input.version >= 1;
      let socialPayload: Record<string,unknown> = {};
      let valid = true;
      switch (input.action) {
        case 'invitation-decline':
          valid=validId(input.invite); socialPayload={invite:input.invite}; break;
        case 'suggestion-confirm': case 'suggestion-dismiss':
        case 'connection-remove': case 'block': case 'unblock': case 'stop-inclusion': case 'allow-inclusion': case 'group-delete':
          valid=validId(input.id); socialPayload={id:input.id}; break;
        case 'group-create':
          valid=validTitle(input.title); socialPayload={title:input.title}; break;
        case 'group-rename':
          valid=validId(input.id)&&validVersion&&validTitle(input.title);
          socialPayload={id:input.id,version:input.version,title:input.title}; break;
        case 'group-set-members':
          valid=validId(input.id)&&validVersion&&list(input.members,11,v=>uuid.test(v));
          socialPayload={id:input.id,version:input.version,members:input.members}; break;
        case 'targets-list': case 'targets-set':
          valid=validId(input.mealId)&&(input.action==='targets-list'||list(input.targets,11,v=>uuid.test(v)));
          socialPayload={mealId:input.mealId,...(input.action==='targets-set'?{targets:input.targets}:{})}; break;
        case 'report':
          valid=[input.id,input.mealId,input.invite].filter(value=>value!==undefined).length<=1&&
            (input.id===undefined||validId(input.id))&&(input.mealId===undefined||validId(input.mealId))&&
            (input.invite===undefined||validId(input.invite))&&
            ['spam','harassment','impersonation','private_info','other'].includes(input.reason)&&(input.text===undefined||text(input.text,500));
          socialPayload={reason:input.reason,...(input.id===undefined?{}:{id:input.id}),
            ...(input.mealId===undefined?{}:{mealId:input.mealId}),...(input.invite===undefined?{}:{invite:input.invite}),
            ...(input.text===undefined?{}:{text:input.text})}; break;
      }
      if (!valid) return reply({error:'invalid_request'},400);
      const {data,error}=await db.rpc('meal_social_action',{actor:canonical,actor_name:name,operation:input.action,payload:socialPayload});
      if (error) return reply({error:'The request is unavailable. Please retry.'},503);
      if (input.action==='invitation-decline') {
        return data?.ok===true && !data.error ? reply({ok:true}) : reply({error:'unavailable'},409);
      }
      return reply(data,data?.error?409:200);
    }
    if (input.action === 'agent-check') {
      if (typeof input.id !== 'string' || !uuid.test(input.id)) return reply({error:'invalid_request'},400);
      if(input.scope!==undefined&&!['next-week','weekends','weeknights','skip'].includes(input.scope))return reply({error:'unavailable'},409);
      if(input.scope==='skip'&&(typeof input.skip!=='string'||!time(input.skip)))return reply({error:'unavailable'},409);
      const result=await agentCheck(db,canonical,input.id,{scope:input.scope,skip:input.scope==='skip'?input.skip:undefined});
      return reply(result,'error' in result ? (result.error==='forbidden'?403:409) : 200);
    }
    if(typeof input.action==='string'&&input.action.startsWith('agent-'))return reply({error:'unavailable'},409);
    if (input.action === 'dinner-photo') {
      if (typeof input.id !== 'string' || !uuid.test(input.id)) return reply({error:'Dinner unavailable.'},404);
      const {data:plan,error} = await db.from('meal_plans').select('id,owner,version,details').eq('id',input.id).maybeSingle();
      if (error) return reply({error:'Restaurant photo unavailable.'},503);
      if (!plan) return reply({error:'Dinner unavailable.'},404);
      if (plan.owner !== canonical) {
        const {data:member,error:memberError} = await db.from('meal_plan_members').select('meal_id').eq('meal_id',plan.id).eq('account',canonical).maybeSingle();
        if (memberError) return reply({error:'Restaurant photo unavailable.'},503);
        if (!member) return reply({error:'Open the invitation to join this dinner first.'},403);
      }
      return dinnerPhoto(plan, input.attempt);
    }
    if (!remembered && verifiedEmail) await saveCalendarEmail(db,canonical,verifiedEmail);
    if (typeof input.action === 'string' && input.action.startsWith('calendar-')) {
      try {
        const result=await calendarAction(db,canonical,input,req.headers.get('origin'));
        if(input.action==='calendar-refresh')EdgeRuntime.waitUntil(runCalendarJobs(db).catch(()=>{}));
        return reply(result);
      } catch(error) {return reply({error:error instanceof Error?error.message:'Calendar request failed.'},400);}
    }
    const { action, id, invite, version, details, vote, attendance, restaurant, googleCredential, city, food, persistent, photo, placeId } = input;
    if(action==='place-photo') {
      const result=await searchPlacePhoto(placeId,Deno.env.get('GOOGLE_PLACES_API_KEY'),async()=>await db.rpc('meal_reserve_photo'));
      return reply(result.body,result.status);
    }
    if (action === 'photo') {
      if (typeof photo !== 'string' || photo.length > 2000 || !/^places\/[\w-]+\/photos\/[\w-]+$/.test(photo)) return reply({error:'Photo unavailable.'},400);
      const key=Deno.env.get('GOOGLE_PLACES_API_KEY');
      const {data:reserved,error}=await db.rpc('meal_reserve_photo');
      if(!key||error||!reserved) return reply({error:'Photo preview unavailable. You can view photos on Google Maps.'},429);
      try {
        const target=new URL('https://places.googleapis.com/v1/'+photo+'/media');
        target.searchParams.set('maxWidthPx','480');target.searchParams.set('skipHttpRedirect','true');
        const response=await fetch(target,{headers:{'X-Goog-Api-Key':key},signal:AbortSignal.timeout(8000)});
        if(!response.ok) return reply({error:'Photo unavailable.'},502);
        const data=await response.json();
        const uri=new URL(data.photoUri);
        if(uri.protocol!=='https:' || !(uri.hostname==='googleusercontent.com'||uri.hostname.endsWith('.googleusercontent.com'))) return reply({error:'Photo unavailable.'},502);
        return reply({url:uri.href});
      } catch {return reply({error:'Photo unavailable.'},502);}
    }
    if (action === 'places') {
      if(input.dietTerms!==undefined && !validDietTerms(input.dietTerms))return reply({error:'unavailable'},409);
      if (typeof city !== 'string' || !city.trim() || city.length > 120 ||
          typeof food !== 'string' || food.length > 100) {
        return reply({ error: 'Enter a city and a food type of up to 100 characters.' }, 400);
      }
      const key = Deno.env.get('GOOGLE_PLACES_API_KEY');
      if (!key) return reply({ error: 'Live Google Maps search is unavailable.' }, 503);
      const { data: reserved, error: quotaError } = await db.rpc('meal_reserve_places_search');
      if (quotaError) return reply({ error: 'Restaurant search is temporarily unavailable.' }, 503);
      if (!reserved) return reply({ error: 'Enkai reached its monthly Google Maps search limit. You can still search in Google Maps.' }, 429);
      try {
        const result = await fetch('https://places.googleapis.com/v1/places:searchText', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': key,
            'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.rating,places.userRatingCount,places.priceLevel,places.primaryTypeDisplayName,places.attributions,places.photos,places.regularOpeningHours,places.googleMapsUri',
          },
          body: JSON.stringify({
            textQuery: placesTextQuery(city,food,input.dietTerms),
            includedType: 'restaurant',
            pageSize: 20,
          }),
          signal: AbortSignal.timeout(10000),
        });
        if (!result.ok) return reply({ error: 'Google Maps search is temporarily unavailable.' }, 502);
        const { places = [] } = await result.json();
        return reply(places);
      } catch {
        return reply({ error: 'Google Maps search did not respond. Try again.' }, 502);
      }
    }
    if (action === 'remember' && !remembered) {
      try {
        const signInEmail = !microsoft || canonical === 'microsoft:'+actor ? verifiedEmail : undefined;
        const {token, digest} = await createRememberedSession(actor, name, microsoft, persistent);
        refreshProfileIdentity(canonical, googlePicture, signInEmail, {sessionDigest: digest});
        return reply({ token });
      } catch {
        return reply({ error: 'Could not save your sign-in on this browser.' }, 503);
      }
    }
    let payload;
    let warmPhotoIds = false;
    let linkedGoogle = null;
    let chosen: {name:string; placeId?:string} | undefined;
    if (action === 'link' && microsoft && !remembered && typeof googleCredential === 'string' && googleCredential.length <= 10000) {
      try {
        const verified = await verifyGoogle(googleCredential);
        linkedGoogle = verified.sub;
        googlePicture = verified.picture ?? null;
        verifiedEmail = verified.email;
      }
      catch { return reply({ error: 'Google account could not be verified. Try signing in again.' }, 400); }
      payload = {};
    } else if (action === 'list') payload = {};
    else if (action === 'join' && typeof invite === 'string' && uuid.test(invite) &&
      (input.connect === undefined || input.connect === 1)) payload = { invite, ...(input.connect===1?{connect:1}:{}) };
    else if (action === 'suggest' && typeof id === 'string' && uuid.test(id) && typeof restaurant === 'string' && label(restaurant) && restaurant.length <= 120 &&
      (placeId === undefined || (typeof placeId === 'string' && /^[\w-]{1,255}$/.test(placeId)))) payload = { id, restaurant, ...(placeId?{placeId}:{}) };
    else if (action === 'rsvp' && typeof id === 'string' && uuid.test(id) &&
             ['going', 'maybe', 'declined'].includes(attendance)) {
      payload = { id, attendance, calendarAccept: input.calendarAccept === true };
    }
    else if (action === 'respond' && typeof id === 'string' && uuid.test(id) &&
             Number.isSafeInteger(version) && list(vote?.times, 10, time) && list(vote?.restaurants, 30, label) &&
             (attendance === undefined || ['going', 'maybe', 'declined'].includes(attendance))) {
      payload = { id, version, vote, calendarAccept: input.calendarAccept === true, ...(attendance ? { attendance } : {}) };
    }
    else if (action === 'vote' && typeof id === 'string' && uuid.test(id) &&
             list(vote?.times, 10, time) && list(vote?.restaurants, 30, label)) {
      payload = { id, vote: { times: vote.times, restaurants: vote.restaurants } };
    } else if (action === 'create' || action === 'manage') {
      if (action==='create' && ((input.targets!==undefined&&!list(input.targets,11,v=>uuid.test(v))) ||
        (input.groups!==undefined&&!list(input.groups,50,v=>uuid.test(v))))) return reply({error:'invalid_request'},400);
      if (!details || (details.timeZone !== undefined && !validTimeZone(details.timeZone)) || !text(details.title, 100) || !details.title.trim() || !text(details.location, 120) ||
          ![60, 90, 120, 150, 180, 240].includes(details.duration) ||
          !list(details.times, 10, time) || !list(details.restaurants, 30, label) ||
          (!details.times.length && !details.restaurants.length) ||
          !list(details.guests, 50, label) || !list(details.attending, 50, label) ||
          !['Unbooked', 'Booked', 'Confirmed', 'In-person booking only'].includes(details.status) ||
          (details.selectedTime !== '' && !details.times.includes(details.selectedTime)) ||
          (details.restaurant !== '' && !details.restaurants.includes(details.restaurant)) ||
          (action === 'manage' && (typeof id !== 'string' || !uuid.test(id) || !Number.isSafeInteger(version)))) {
        return reply({ error: 'Check the meal details and poll options.' }, 400);
      }
      const { title, location, duration, times, restaurants, guests, attending, status, selectedTime, restaurant } = details;
      let timeZone = details.timeZone;
      let hostName = name;
      let venues=details.venues;
      let photoLookupMisses;
      if (venues !== undefined && (!Array.isArray(venues)||venues.length>30||venues.some(v=>
        !v || !details.restaurants.includes(v.name) || !validPlaceId(v.placeId)))) return reply({error:'Check the restaurant choices.'},400);
      if (action === 'manage') {
        const { data: existing, error: lookupError } = await db.from('meal_plans').select('details').eq('id', id).maybeSingle();
        if (lookupError) return reply({ error: 'Could not check the dinner time zone. Please retry.' }, 503);
        timeZone ??= existing?.details?.timeZone;
        hostName = existing?.details?.hostName || 'Your host';
        // Older clients may submit the empty venues array they opened before a
        // background lookup completed. Preserve IDs for the retained options.
        const retained = (existing?.details?.venues || []).filter((v: any) =>
          restaurants.includes(v?.name) && validPlaceId(v?.placeId) && !venues?.some((item: any) => item.name === v.name));
        venues = [...(venues || []), ...retained].slice(0, 30);
        const misses = existing?.details?.photoLookupMisses;
        if (misses?.day === new Date().toISOString().slice(0, 10) && Array.isArray(misses.names))
          photoLookupMisses = {day: misses.day, names: misses.names.filter((n: string) => restaurants.includes(n)),
            ...(Array.isArray(misses.background) ? {background: misses.background.filter((n: string) => restaurants.includes(n))} : {})};
        if (restaurant && restaurant !== existing?.details?.restaurant) {
          chosen = {name:restaurant, placeId:venues.find((v:{name:string}) => v.name === restaurant)?.placeId};
        }
      }
      payload = { id, version, details: {
        title, location, duration, times, restaurants, guests, attending, status, selectedTime, restaurant,
        hostName,
        calendarEnabled: details.calendarEnabled === true,
        cancelled: details.cancelled === true,
        venues:(venues||[]).map((v:{name:string;placeId:string})=>({name:v.name,placeId:v.placeId})),
        ...(photoLookupMisses ? {photoLookupMisses} : {}),
        ...(timeZone ? { timeZone } : {}),
      } };
      if (action==='create') payload={...payload,...(input.targets===undefined?{}:{targets:input.targets}),
        ...(input.groups===undefined?{}:{groups:input.groups})};
      warmPhotoIds = restaurants.some((n: string) => !selectedPlaceId({venues}, n) && needsDinnerPhoto({location, timeZone}, n));
    } else return reply({ error: 'Invalid planner request.' }, 400);

    const { data, error } = microsoft
      ? await db.rpc('meal_microsoft_action', { ms_sub: actor, actor_name: name, operation: action, payload, verified_google_sub: linkedGoogle })
      : await db.rpc('meal_planner_action', { actor, actor_name: name, operation: action, payload });
    if (error) {
      console.error('Planner database operation failed', action, error.code);
      return reply({ error: 'The meal planner could not save or load this request. Please retry.' }, 503);
    }
    if (action === 'link' && linkedGoogle && !data?.error) {
      refreshProfileIdentity(linkedGoogle, googlePicture, verifiedEmail, {linkedMicrosoft: actor});
    }
    if(!data?.error&&['create','manage','respond','rsvp','join'].includes(action)) {
      EdgeRuntime.waitUntil(runCalendarJobs(db,data.id,1).catch(()=>{}));
    }
    if (!data?.error && data?.id && warmPhotoIds) {
      try {
        EdgeRuntime.waitUntil(warmDinnerPlaceIds(db, data.id, Deno.env.get('GOOGLE_PLACES_API_KEY')).catch(() => {}));
      } catch { /* Scheduling a background photo lookup must not fail the saved edit. */ }
    }
    if (action === 'list' && Array.isArray(data)) {
      await prepareDinnerList(db, data, Deno.env.get('GOOGLE_PLACES_API_KEY'), job => EdgeRuntime.waitUntil(job));
    }
    // Observe only successful existing operations. Pass restaurant choices, never time votes or RSVP answers.
    if (!data?.error && data?.id === id && id) {
      if (action === 'suggest') await recordSignals(db, canonical, id, [{kind:'suggest', name:restaurant, placeId}]);
      if (action === 'vote' || action === 'respond' || action === 'rsvp') {
        const events: Signal[] = (action === 'rsvp' ? [] : vote.restaurants).map((name:string) => ({kind:'vote', name}));
        if (action === 'rsvp' || (action === 'respond' && attendance)) events.push({kind:'rsvp'});
        await recordSignals(db, canonical, id, events);
      }
      if (chosen) await markChosen(db, canonical, id, chosen.name, chosen.placeId);
    }
    return reply(data, data?.error ? 409 : 200);
  } catch {
    if (input.action === 'delete-account') {
      console.error('Account deletion failed', 'UNAVAILABLE');
      return reply({error: 'Could not delete your account. Please try again.'}, 503);
    }
    return reply({ error: 'Could not read the planner request.' }, 400);
  }
}

// No request-scoped origin is stored in shared state: concurrent web/native
// requests each receive their own CORS header, including early returns/OPTIONS.
Deno.serve(async req => reflectOrigin(await handleRequest(req), req.headers.get('origin')));
