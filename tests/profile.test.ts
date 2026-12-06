import {strict as assert} from 'node:assert';
import {Buffer} from 'node:buffer';
import {AVATAR_URL_SECONDS, MAX_AVATAR_BYTES, avatarBytes, captureProfileIdentity, drainAvatarCleanup,
  googlePicture, profileAction} from '../supabase/functions/_shared/profile.ts';

const asset = await Deno.readFile(new URL('../assets/restaurants/langdon-hall-card.webp',import.meta.url));
const id = '72342513-5111-4321-a111-1234567890ab';
const path = id + '/' + id + '.webp';
const provider = 'https://lh3.googleusercontent.com/a/test';
const hash = 'a'.repeat(64);
const jpg = Uint8Array.from([255,216,255,192,0,11,8,0,1,0,1,1,1,17,0,255,218,0,8,1,1,0,0,63,0,0,255,217]);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

Deno.test('edge checks processed size, MIME, base64, WebP container signature and JPEG frame markers', () => {
  assert.deepEqual(avatarBytes('image/webp',b64(asset)),asset);
  assert.deepEqual(avatarBytes('image/jpeg',b64(jpg)),jpg);
  const exact = new Uint8Array(MAX_AVATAR_BYTES);
  exact.set(jpg.subarray(0,-2)); exact.set([255,217],exact.length - 2);
  assert.equal(avatarBytes('image/jpeg',b64(exact))?.length,MAX_AVATAR_BYTES);
  for (const [mime,data] of [
    ['image/jpeg',b64(new Uint8Array(MAX_AVATAR_BYTES + 1))],['image/webp',b64(jpg)],['image/jpeg',b64(asset)],
    ['image/png',b64(asset)],['image/svg+xml',btoa('<svg/>')],['image/jpeg',btoa('<html>')],['image/jpeg','+++?'],
    ['image/jpeg',b64(jpg.subarray(0,-1))],['image/jpeg',btoa('\xff\xd8\xff\xd9')],['image/webp',b64(asset.subarray(0,-3))],
    ['image/webp','data:image/webp;base64,' + b64(asset)],
  ]) assert.equal(avatarBytes(mime,data),null);
});

function setup() {
  const state = {stored:{name:'Alex Cook',colorIndex:2,path:null as string|null,provider:null as string|null,
    gravatarHash:null as string|null,bio:'',showBio:false,gravatarEnabled:false,gravatarReady:false},
    visible:true, signError:false, uploadError:false, removeError:false, cleanup:[] as string[]};
  const calls: {fn:string; args:any}[] = [];
  const storage = {
    createSignedUrls(paths:string[], seconds:number) {
      assert.equal(seconds,AVATAR_URL_SECONDS); assert.equal(seconds,300);
      calls.push({fn:'sign',args:paths});
      return Promise.resolve({data:state.signError ? [] : paths.map(path => ({path,signedUrl:'https://storage.invalid/signed',error:null})),error:null});
    },
    upload(key:string,bytes:Uint8Array,options:Record<string,unknown>) {
      assert.equal(key,path); assert.deepEqual(bytes,asset);
      assert.deepEqual(options,{contentType:'image/webp',upsert:false,cacheControl:'0'});
      calls.push({fn:'upload',args:key}); return Promise.resolve({error:state.uploadError || null});
    },
    remove(paths:string[]) {
      calls.push({fn:'remove',args:paths}); return Promise.resolve({error:state.removeError || null});
    },
  };
  const db = {
    async rpc(fn:string,args:any) {
      calls.push({fn,args});
      if (fn === 'meal_avatar_cleanup') {
        if (args.abandon_path) state.cleanup = [args.abandon_path];
        if (args.removed_paths) state.cleanup = state.cleanup.filter(path => !args.removed_paths.includes(path));
        return {data:[...state.cleanup],error:null};
      }
      assert.equal(fn,'meal_profile_action');
      if (args.operation === 'provider') return {data:{ok:true},error:null};
      assert.equal(args.actor,'verified-owner');
      assert.equal(args.session_digest,'digest');
      let data: any = {profile:state.stored};
      if (args.operation === 'reserve') data = {path};
      if (args.operation === 'publish') state.stored.path = args.payload.path;
      if (args.operation === 'list') data = {profiles:state.visible ? {[id]:state.stored} : {}};
      if (args.operation === 'connection' && !state.visible) data = {error:'unavailable'};
      return {data,error:null};
    },
    storage:{from(bucket:string) {assert.equal(bucket,'avatars'); return storage;}},
  };
  const call = (action:string,input={}) => profileAction(db,'verified-owner','Alex Cook',{action,...input},'digest');
  return {state,calls,db,call};
}

Deno.test('Google claim is host-checked; only the normalized verified email hash enters profile storage', async () => {
  const {db,calls} = setup();
  const proof = {sessionDigest:'verified-session'};
  for (const value of ['javascript:alert(1)','http://lh3.googleusercontent.com/a',
    'https://lh3.googleusercontent.com.attacker.example/a','https://user@lh3.googleusercontent.com/a',
    'https://evil.example:345/photo']) assert.equal(googlePicture(value),null);
  await captureProfileIdentity(db,'verified-owner','https://invalid.example/a',null,proof);
  assert.equal(calls.length,0);
  await captureProfileIdentity(db,'verified-owner',provider,' TEST@Example.com ',proof);
  assert.deepEqual(calls.at(-1)?.args.payload,{url:provider,hash:'973dfe463ec85785f5f95af5ba3906eedb2d931c24e69824a89ea65dba4e813b'});
  await captureProfileIdentity(db,'verified-owner',null,null,proof);
  assert.deepEqual(calls.at(-1)?.args.payload,{url:null},'A verified Google sign-in without picture removes the stale URL');
  const count = calls.length;
  await captureProfileIdentity(db,'verified-owner',undefined,null,proof);
  assert.equal(calls.length,count,'Microsoft sign-in leaves the Google photo intact');
});

Deno.test('identity capture absorbs RPC errors, rejections and synchronous failures', async () => {
  const {db} = setup();
  const failure = new Error('private database details');
  for (const rpc of [
    () => Promise.resolve({data:null, error:failure}),
    () => Promise.reject(failure),
    () => { throw failure; },
  ]) await captureProfileIdentity({...db, rpc}, 'verified-owner', provider, null, {sessionDigest:'verified-session'});
});

Deno.test('one authorized projection drives source order and fallbacks without exposing storage metadata', async () => {
  const {call,state,calls} = setup();
  const get = async () => {
    const result = await call('profile-get');
    assert.ok('profile' in result && result.profile);
    return result.profile;
  };
  assert.equal((await get()).source,'initials');
  state.stored.gravatarHash = hash;
  const gravatarUrl = (await get()).url!;
  assert.match(gravatarUrl,/gravatar\.com\/avatar\/[a-f0-9]{64}\?s=256&d=404$/);
  state.stored.provider = provider;
  assert.deepEqual((await get()).fallbackUrls,[gravatarUrl]);
  const upload = await call('profile-upload',{data:b64(asset),mime:'image/webp',actor:'spoof',path:'spoof'});
  assert.ok('profile' in upload && upload.profile);
  assert.deepEqual(upload.profile.fallbackUrls,[provider,gravatarUrl]);
  assert.equal(upload.profile.source,'upload');
  assert.ok(!JSON.stringify(upload).includes(path));
  assert.equal(upload.profile.initials,'AC');
  assert.deepEqual(calls.find(c => c.args?.operation === 'reserve')?.args.payload,{mime:'image/webp'});
  state.signError = true;
  assert.equal((await get()).source,'provider');
  assert.equal((await get()).hasUpload,true);
  state.visible = false;
  const before = calls.filter(c => c.fn === 'sign').length;
  assert.ok('error' in await call('profile-get',{connectionId:id}));
  assert.deepEqual(await call('profile-list',{connectionIds:[id]}),{profiles:{}});
  assert.equal(calls.filter(c => c.fn === 'sign').length,before,'A denied lookup must never sign');
});

Deno.test('manual updates allow only explicit fields, count Unicode characters, and deny oversized requests before storage', async () => {
  const {call,calls} = setup();
  const bio = '🍜'.repeat(280);
  await call('profile-save',{bio,showBio:false,actor:'other',path:'spoof',gravatarHash:hash,provider});
  assert.deepEqual(calls.find(c => c.args?.operation === 'save')?.args.payload,{bio,showBio:false});
  const before = calls.length;
  for (const input of [{bio:bio+'x'},{showBio:'false'},{gravatarEnabled:1},{path:'spoof'},{bio:42}]) {
    assert.ok('error' in await call('profile-save',input));
  }
  assert.ok('error' in await call('profile-upload',{mime:'image/jpeg',data:'truncated'}));
  assert.ok('error' in await call('profile-list',{connectionIds:Array(51).fill(id)}));
  assert.equal(calls.length,before);
});

Deno.test('failed uploads abandon reserved paths and failed Storage erasure stays queued until acknowledgement', async () => {
  const {call,db,calls,state} = setup();
  state.uploadError = true; state.removeError = true;
  assert.ok('error' in await call('profile-upload',{mime:'image/webp',data:b64(asset)}));
  assert.deepEqual(state.cleanup,[path]);
  assert.ok(!calls.some(c => c.args?.operation === 'publish' || c.args?.removed_paths));
  state.removeError = false;
  await drainAvatarCleanup(db);
  assert.deepEqual(calls.at(-1)?.args,{removed_paths:[path]});
  assert.deepEqual(state.cleanup,[]);
});
