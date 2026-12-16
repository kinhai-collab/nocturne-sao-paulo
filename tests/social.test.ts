import {strict as assert} from 'node:assert';
import {generateKeyPair,exportJWK,SignJWT} from 'npm:jose@6.2.12';

Deno.test('Social handler: verified identities, strict validation, allowlisted payloads and routing without real network', async () => {
  const originalFetch=globalThis.fetch, originalServe=Deno.serve, originalEnvGet=Deno.env.get;
  const originalRuntime=(globalThis as any).EdgeRuntime;
  const env:Record<string,string>={SUPABASE_URL:'https://synthetic.invalid',SUPABASE_SERVICE_ROLE_KEY:'synthetic-service-key',GOOGLE_PLACES_API_KEY:'synthetic-places-key'};
  Deno.env.get=key=>env[key];
  let handler:any, rememberedMicrosoft=false, rpcResult:any={ok:true}, failRPC=false, responseText='';
  let notificationListFailure:'missing'|'transport'|'application'|'null-page'|null=null;
  const calls:{rpc:string;body:any}[]=[],logs:unknown[][]=[],jobs:Promise<unknown>[]=[];
  const methods:string[]=[];
  const removedAvatars: string[][] = [];
  const placesQueries:any[]=[];
  const photoReads:string[]=[];
  let lookupPlan:any={id:'11111111-1111-4111-8111-111111111111',owner:'someone-else'},lookupMember=false;
  let previewDetails:any={title:'Invitation',hostName:'Host',location:'Toronto'};
  const originalConsole={log:console.log,warn:console.warn,error:console.error};
  for (const key of ['log','warn','error'] as const) console[key]=(...args:unknown[])=>logs.push(args);
  Deno.serve=((h:any)=>{handler=h;return {};}) as typeof Deno.serve;
  (globalThis as any).EdgeRuntime={waitUntil:(task:Promise<unknown>)=>jobs.push(task)};
  const {privateKey,publicKey}=await generateKeyPair('RS256');
  const jwk={...await exportJWK(publicKey),kid:'synthetic-key',alg:'RS256',use:'sig'};
  const google=await new SignJWT({sub:'123456789',email_verified:true,name:'Google Name'})
    .setProtectedHeader({alg:'RS256',kid:jwk.kid}).setIssuer('https://accounts.google.com')
    .setAudience('701098268942-l2sf5ldelqt3b4q1jro8cppv18bcvdlq.apps.googleusercontent.com').setIssuedAt().setExpirationTime('1h').sign(privateKey);
  const microsoft=await new SignJWT({sub:'raw-microsoft-sub',name:'Microsoft Name',tid:'9188040d-6c67-4c5b-b112-36a304b66dad'})
    .setProtectedHeader({alg:'RS256',kid:jwk.kid}).setIssuer('https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0')
    .setAudience('f3b49437-bb05-4ea3-a4cb-9925ea767320').setIssuedAt().setExpirationTime('1h').sign(privateKey);
  globalThis.fetch=(async(input:any,init:any={})=>{
    const url=new URL(String(input));
    if(url.hostname==='places.googleapis.com') {
      assert.equal(url.pathname,'/v1/places:searchText');
      placesQueries.push(JSON.parse(init.body));
      return Response.json({places:[]});
    }
    if(url.hostname==='www.googleapis.com'||url.hostname==='login.microsoftonline.com') {
      assert(url.pathname.endsWith('/certs')||url.pathname.endsWith('/keys'));
      return Response.json({keys:[jwk]});
    }
    assert.equal(url.origin,'https://synthetic.invalid','No real network requests');
    methods.push(init.method||'GET');
    if(url.pathname==='/storage/v1/object/avatars' && init.method==='DELETE') {
      removedAvatars.push(JSON.parse(init.body).prefixes);
      return Response.json([]);
    }
    if(url.pathname.endsWith('/meal_remembered_sessions'))return Response.json({account:rememberedMicrosoft?'raw-microsoft-sub':'remembered-google',display_name:'Remembered Name',microsoft:rememberedMicrosoft});
    if(url.pathname.endsWith('/meal_microsoft_links'))return Response.json({google_sub:'canonical-google'});
    if(url.pathname.endsWith('/meal_plans')) {
      if(url.searchParams.has('id') && ['id,version,details','details'].includes(url.searchParams.get('select') || '')) {
        photoReads.push(url.searchParams.get('select')!);
        // A failed background lookup must leave a successful create/edit intact.
        if(url.searchParams.get('select')==='id,version,details')return Response.json({code:'synthetic_failure'},{status:400});
        return Response.json({details:{venues:[]}});
      }
      assert.equal(url.searchParams.get('invite'),'eq.22222222-2222-4222-8222-222222222222');
      if(url.searchParams.get('select')==='id,version,details')return Response.json({id:lookupPlan.id,version:1,
        details:previewDetails});
      assert.equal(url.searchParams.get('select'),'id,owner');
      return Response.json(lookupPlan);
    }
    if(url.pathname.endsWith('/meal_plan_members')) {
      assert.equal(url.searchParams.get('select'),'meal_id');
      assert.equal(url.searchParams.get('account'),'eq.remembered-google');
      assert.equal(url.searchParams.get('meal_id'),'eq.11111111-1111-4111-8111-111111111111');
      return Response.json(lookupMember?{meal_id:lookupPlan.id}:null);
    }
    if(url.pathname.includes('/rpc/')) {
      const rpc=url.pathname.split('/').at(-1)!;
      if(rpc==='meal_calendar_claim')return Response.json([]);
      calls.push({rpc,body:JSON.parse(init.body)});
      if(rpc==='meal_notifications_list') {
        if(notificationListFailure==='missing')return Response.json({code:'PGRST202'},{status:404});
        if(notificationListFailure==='transport')throw new Error('Notification RPC request failed');
        if(notificationListFailure==='application')return Response.json({error:'profile enrichment unavailable'});
        if(notificationListFailure==='null-page')return Response.json(null);
      }
      return failRPC?Response.json({code:'synthetic_failure'},{status:500}):Response.json(rpcResult);
    }
    throw Error('Unexpected synthetic request '+url.pathname);
  }) as typeof fetch;
  const id='11111111-1111-4111-8111-111111111111',id2='22222222-2222-4222-8222-222222222222';
  const token='nocturne_'+'a'.repeat(64);
  const call=async(body:any,credential=token,provider?:string)=>{
    const response=await handler(new Request('https://synthetic.invalid/functions/v1/meal-planner',{method:'POST',
      headers:{origin:'https://kinhai-collab.github.io',...(credential?{authorization:'Bearer '+credential}:{}),...(provider?{'authorization-provider':provider}:{})},body:JSON.stringify(body)}));
    responseText=await response.text();
    return {status:response.status,body:JSON.parse(responseText)};
  };
  try {
    await import('../supabase/functions/meal-planner/index.ts');
    assert(handler);
    const beforePreview=methods.length;
    assert.deepEqual(await call({action:'preview',invite:id2}),{status:200,
      body:{title:'Invitation',location:'Toronto',photoRestaurant:'',cancelled:false,hasPhoto:false,hostName:'Host'}});
    assert.deepEqual(methods.slice(beforePreview),['GET'],'Signed-in preview only reads; no view tracking write');
    assert.equal(calls.length,0,'Preview never calls a social or other mutating RPC');
    previewDetails={title:'Dinner',location:'Toronto',timeZone:'America/Toronto',restaurant:'Cedar',cancelled:false,hostName:'  Chloe Smith  ',
      guests:['PRIVATE_GUEST'],attending:['PRIVATE_ATTENDEE'],times:['PRIVATE_TIME'],selectedTime:'PRIVATE_SELECTED_TIME',
      responses:[{name:'PRIVATE_RESPONSE'}],members:['PRIVATE_MEMBER'],targets:['PRIVATE_TARGET'],
      venues:[{name:'PRIVATE_VENUE',placeId:'PRIVATE_PLACE'}],groups:['PRIVATE_GROUP'],joinedCount:987,
      attendanceResponses:[{name:'PRIVATE_ATTENDANCE'}],diet:{tags:['vegan','nut-allergy'],note:'PRIVATE_DIET_NOTE'},
      diets:[{name:'PRIVATE_DIET_NAME',tags:['halal'],note:'PRIVATE_DIET_NOTE'}]};
    const publicPreview=await call({action:'preview',invite:id2},'');
    assert.deepEqual(publicPreview,{status:200,body:{title:'Dinner',location:'Toronto',restaurant:'Cedar',
      photoRestaurant:'Cedar',cancelled:false,hasPhoto:true,hostName:'Chloe'}});
    assert.deepEqual(Object.keys(publicPreview.body).sort(),['title','location','restaurant','photoRestaurant','cancelled','hasPhoto','hostName'].sort());
    assert.doesNotMatch(JSON.stringify(publicPreview.body),/PRIVATE_|987|Smith|guests|attending|times|selectedTime|responses|members|targets|venues|groups/);
    previewDetails.hostRemoved=true;
    assert.deepEqual((await call({action:'preview',invite:id2},'')).body,
      {...publicPreview.body,hostName:'Your host',hostRemoved:true});
    assert.equal(calls.length,0,'Signed-out preview never joins or writes');
    assert.equal((await call({action:'connections-list'},'')).status,401);
    assert.equal((await call({action:'invitation-decline',invite:id2},'')).status,401);
    assert.equal(calls.length,0);
    assert.equal((await call({action:'invitation-member',invite:id2},'')).status,401);
    assert.equal((await call({action:'invitation-member',invite:'bad'})).status,400);
    assert.deepEqual(await call({action:'invitation-member',invite:id2,account:'SPOOF'}),{status:200,body:{id:null}});
    lookupMember=true;
    assert.deepEqual(await call({action:'invitation-member',invite:id2}),{status:200,body:{id}});
    lookupMember=false;lookupPlan.owner='remembered-google';
    assert.deepEqual(await call({action:'invitation-member',invite:id2}),{status:200,body:{id}});
    lookupPlan=null;
    assert.deepEqual(await call({action:'invitation-member',invite:id2}),{status:200,body:{id:null}});
    assert.equal(calls.length,0,'Membership lookup never calls a mutating RPC');
    const deletion={action:'delete-account',confirm:'DELETE',actor:'spoof',microsoft:true,session_digest:'spoof'};
    assert.equal((await call(deletion,'')).status,401);
    for(const confirm of [undefined,true,'delete',' DELETE']) {
      assert.equal((await call({...deletion,confirm})).status,400);
    }
    assert.equal(calls.length,0,'Auth and explicit confirmation are required before deleting');
    rpcResult={ok:true,privateField:'not for clients'};
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token))),
      byte=>byte.toString(16).padStart(2,'0')).join('');
    for (const [credential,provider,subject,isMicrosoft] of [
      [token,'microsoft','remembered-google',false], [google,'google','123456789',false],
      [microsoft,'microsoft','raw-microsoft-sub',true],
    ] as const) {
      assert.deepEqual(await call(deletion,credential,provider),{status:200,body:{ok:true}});
      assert.deepEqual(calls.at(-1),{rpc:'meal_delete_account',body:{actor:subject,microsoft:isMicrosoft,
        ...(credential===token?{session_digest:digest}:{})}});
    }
    const ownedAvatar=id+'/'+id2+'.webp';
    rpcResult={ok:true,avatarCleanup:[ownedAvatar]};
    assert.deepEqual(await call({...deletion,avatarCleanup:['spoof.jpg']}),{status:200,body:{ok:true}});
    assert.deepEqual(removedAvatars,[[ownedAvatar]]);
    assert.deepEqual(calls.at(-1),{rpc:'meal_avatar_cleanup',body:{removed_paths:[ownedAvatar]}});
    rpcResult={profile:{name:'Remembered Name',colorIndex:0,path:null,provider:null,gravatarHash:null,
      bio:'',gravatarEnabled:false,showBio:false,gravatarReady:false}};
    const profileStart=calls.length;
    const profileRead=await call({action:'profile-get',actor:'spoof',session_digest:'spoof',path:'other/avatar.webp'});
    assert.equal(profileRead.status,200);
    assert.equal(profileRead.body.profile.source,'initials');
    assert.deepEqual(calls[profileStart],{rpc:'meal_profile_action',body:{
      actor:'remembered-google',actor_name:'Remembered Name',operation:'get',payload:{},session_digest:digest}});
    assert.equal((await call({action:'profile-upload',mime:'image/webp',data:'A'.repeat(25000)})).status,409,
      'The upload-specific envelope reaches image validation');
    assert.equal((await call({action:'profile-upload',mime:'image/webp',data:'A'.repeat(206001)})).status,413);
    rpcResult={ok:true};
    const cases:[string,any,any][]=[
      ['notifications-list',{}, {offset:0}],['notifications-list',{offset:30},{offset:30}],
      ['notifications-count',{recipient:'SPOOF'},{}],['notifications-read',{ids:[id,id2],account:'SPOOF'},{ids:[id,id2]}],
      ['notifications-read-all',{recipient:'SPOOF'},{}],['notification-open',{id,recipient:'SPOOF'},{id}],
      ['diet-get',{},{}],['diet-remove',{account:'someone-else'},{}],
      ['diet-save',{tags:['vegan','nut-allergy'],note:'Private note',consentVersion:1,account:'SPOOF'},
        {tags:['vegan','nut-allergy'],note:'Private note',consentVersion:1}],
      ['dinner-diets',{mealId:id},{mealId:id}],
      ['lists-get',{},{}],
      ['list-create',{name:'Patios'},{name:'Patios'}],
      ['list-rename',{id,version:2,name:'Weekends'},{id,version:2,name:'Weekends'}],
      ['list-delete',{id,version:2},{id,version:2}],
      ['list-remove',{id,version:3,itemId:id2},{id,version:3,itemId:id2}],
      ['list-save',{id,version:1,place:{name:'Cedar',location:'City',note:'Patio',placeId:'cedar',interested:['DEVICE_ONLY']}},
        {id,version:1,place:{name:'Cedar',location:'City',note:'Patio',placeId:'cedar'}}],
      ['list-save',{id,version:2,itemId:id2,place:{name:'Oak'}},{id,version:2,itemId:id2,place:{name:'Oak',location:'',note:''}}],
      ['list-save',{id,version:2,sourceId:id2,sourceVersion:3,sourceItemId:id,place:{name:'Oak'}},
        {id,version:2,sourceId:id2,sourceVersion:3,sourceItemId:id,place:{name:'Oak',location:'',note:''}}],
      ['lists-import',{importId:id,versions:[{id:id2,version:4,owner:'SPOOF'}],lists:[{name:'Patios',secret:'DEVICE_ONLY',places:[{name:'Cedar',note:'Private',interested:['DEVICE_ONLY']}]}]},
        {importId:id,versions:[{id:id2,version:4}],lists:[{name:'Patios',places:[{name:'Cedar',location:'',note:'Private'}]}]}],
      ...['connections-list','groups-list','blocks-list','invitations-list','suggestions-list','suggestions-status','suggestions-opt-out','suggestions-opt-in'].map(action=>[action,{},{}] as [string,any,any]),
      ['invitation-decline',{invite:id2,id,recipient:'SPOOF'},{invite:id2}],
      ...['connection-remove','block','unblock','stop-inclusion','allow-inclusion','group-delete','suggestion-confirm','suggestion-dismiss'].map(action=>[action,{id},{id}] as [string,any,any]),
      ['group-create',{title:'Family'},{title:'Family'}],
      ['group-rename',{id,version:1,title:'Friends'},{id,version:1,title:'Friends'}],
      ['group-set-members',{id,version:2,members:[id2]},{id,version:2,members:[id2]}],
      ['targets-list',{mealId:id},{mealId:id}],
      ['targets-set',{mealId:id,targets:[id2]},{mealId:id,targets:[id2]}],
      ['report',{id,reason:'spam',text:'Synthetic evidence'},{id,reason:'spam',text:'Synthetic evidence'}],
      ['report',{reason:'other'},{reason:'other'}],
      ['report',{id,reason:'private_info'},{id,reason:'private_info'}],
      ['report',{mealId:id,reason:'private_info'},{mealId:id,reason:'private_info'}],
      ['report',{invite:id2,reason:'private_info',text:'Synthetic evidence'},{invite:id2,reason:'private_info',text:'Synthetic evidence'}],
      ['report',{invite:id2,reason:'spam'},{invite:id2,reason:'spam'}],
    ];
    for(const [action,input,payload] of cases) {
      assert.equal((await call({action,...input,account:'SPOOF',owner:'SPOOF',unknown:'ignored'})).status,200);
      const expected = action === 'notifications-list' ? {rpc:'meal_notifications_list',body:{actor:'remembered-google',actor_name:'Remembered Name',payload}} :
        {rpc:'meal_social_action',body:{actor:'remembered-google',actor_name:'Remembered Name',operation:action,payload}};
      assert.deepEqual(calls.at(-1),expected);
    }
    // An older dispatcher refuses an unknown action. The inbox still uses its own RPC.
    for (const unavailable of [{error:'unavailable'},{error:'private diagnostic'},null]) {
      rpcResult=unavailable;
      assert.deepEqual(await call({action:'invitation-decline',invite:id2}),{status:409,body:{error:'unavailable'}});
    }
    rpcResult={ok:true,guestNames:['Private guest']};
    assert.deepEqual(await call({action:'invitation-decline',invite:id2}),{status:200,body:{ok:true}});
    rpcResult={items:[],hasMore:false,unread:0};
    assert.deepEqual(await call({action:'notifications-list'}),{status:200,body:rpcResult});
    rpcResult={ok:true};
    rememberedMicrosoft=true;
    await call({action:'invitation-decline',invite:id2});
    assert.deepEqual(calls.at(-1),{rpc:'meal_social_action',body:{actor:'canonical-google',
      actor_name:'Remembered Name',operation:'invitation-decline',payload:{invite:id2}}});
    await call({action:'notifications-list'});
    assert.equal(calls.at(-1)!.body.actor,'canonical-google');
    const pageArgs={actor:'canonical-google',actor_name:'Remembered Name',payload:{offset:30}};
    const dinner={id,kind:'invited',snapshot:{title:'Dinner',hostFirstName:'Ari'}};
    rpcResult={items:[dinner,{...dinner,id:id2,snapshot:{title:'Lunch',hostFirstName:'private@example.invalid'}}],hasMore:true,unread:2};
    for(const failure of ['missing','transport','application','null-page'] as const) {
      notificationListFailure=failure;
      const start=calls.length;
      const page=await call({action:'notifications-list',offset:30,recipient:'SPOOF'});
      assert.deepEqual(page,{status:200,body:{items:[dinner,{...dinner,id:id2,snapshot:{title:'Lunch'}}],hasMore:true,unread:2}});
      assert.deepEqual(calls.slice(start),[
        {rpc:'meal_notifications_list',body:pageArgs},
        {rpc:'meal_social_action',body:{...pageArgs,operation:'notifications-list'}},
      ]);
    }
    notificationListFailure='application';
    rpcResult={error:'unavailable'};
    const beforeConflict=calls.length;
    assert.deepEqual(await call({action:'notifications-list'}),{status:409,body:rpcResult});
    assert.deepEqual(calls.slice(beforeConflict).map(call=>call.rpc),['meal_notifications_list','meal_social_action']);
    notificationListFailure=null;
    rpcResult={ok:true};
    await call({action:'lists-get'});
    assert.equal(calls.at(-1)!.body.actor,'canonical-google');
    rememberedMicrosoft=false;
    await call({action:'diet-get'},microsoft,'microsoft');
    assert.equal(calls.at(-1)!.body.actor,'canonical-google');
    await call({action:'connections-list'},google);
    assert.equal(calls.at(-1)!.body.actor,'123456789');assert.equal(calls.at(-1)!.body.actor_name,'Google Name');
    await call({action:'connections-list'},microsoft,'microsoft');
    assert.equal(calls.at(-1)!.body.actor,'canonical-google');assert.equal(calls.at(-1)!.body.actor_name,'Microsoft Name');
    await call({action:'lists-get'},microsoft,'microsoft');
    assert.equal(calls.at(-1)!.body.actor,'canonical-google');
    const invalidLists:any[]=[
      {action:'notifications-list',offset:-1},{action:'notifications-list',offset:1.5},
      {action:'notifications-list',offset:'30'},{action:'notifications-list',offset:2147483618},
      {action:'notifications-read',ids:['bad']},{action:'notifications-read',ids:null},
      {action:'notifications-read',ids:Array.from({length:31},()=>crypto.randomUUID())},
      {action:'notification-open',id:'bad'},{action:'notifications-get-other',recipient:'SPOOF'},
      {action:'lists-share',id}, {action:'list-public',id},
      ...['list-rename','list-delete','list-save','list-remove'].flatMap(action=>[{action,id},{action,id,version:0},{action,id:'bad',version:1}]),
      ...['',null,42,'x'.repeat(61)].map(name=>({action:'list-create',name})),
      {action:'list-save',id,version:1,place:{name:'Cedar',note:'x'.repeat(201)}},
      {action:'list-save',id,version:1,place:{name:'Cedar'},sourceId:id2},
      {action:'list-remove',id,version:1,itemId:'bad'},
      {action:'lists-import',importId:id,versions:[],lists:Array.from({length:21},()=>({name:'List',places:[]}))},
      {action:'lists-import',importId:id,versions:[],lists:[{name:'List',places:Array.from({length:201},()=>({name:'Place'}))}]},
      {action:'lists-import',importId:id,versions:[{id,version:'1'}],lists:[]},
      {action:'lists-import',importId:'bad',versions:[],lists:[]},
    ];
    for(const input of invalidLists) {
      const count:number=calls.length;
      assert.deepEqual(await call(input),{status:409,body:{error:'unavailable'}},JSON.stringify(input));
      assert.equal(calls.length,count);
    }
    assert.equal((await call({action:'lists-get'},'')).status,401);
    const largeImport={action:'lists-import',importId:id,versions:[],lists:[{name:'Large',places:Array.from({length:200},(_,i)=>({name:'Place '+i,note:'x'.repeat(200)}))}]};
    assert(JSON.stringify(largeImport).length>24000);
    assert.equal((await call(largeImport)).status,200,'Full permitted import fits the request limit');
    assert.equal((await call({action:'list',padding:'x'.repeat(24000)})).status,413,'Other request limits remain unchanged');
    const beforeOversize=methods.length;
    const bodyLimit=512000;
    const paddedImport=JSON.stringify({action:'lists-import',padding:''});
    const rawCall=async(body:string)=>handler(new Request('https://synthetic.invalid/functions/v1/meal-planner',{
      method:'POST',headers:{origin:'https://kinhai-collab.github.io'},body}));
    assert.equal((await rawCall(paddedImport.replace('"padding":""','"padding":"'+'x'.repeat(bodyLimit-paddedImport.length)+'"'))).status,401,
      'An import at 512000 bytes reaches authentication');
    assert.equal((await rawCall('x'.repeat(bodyLimit+1))).status,413,'Reject over cap before JSON parsing/authentication');
    assert.equal((await rawCall(JSON.stringify({action:'lists-import',padding:'都'.repeat(180000)}))).status,413,
      'Pre-parse cap counts UTF-8 bytes');
    assert.equal((await rawCall(JSON.stringify({action:'list',padding:'都'.repeat(8100)}))).status,413,
      'The 24000-byte per-action cap also counts UTF-8 bytes');
    assert.equal(methods.length,beforeOversize,'Rejected or unauthenticated requests never look up an account');
    const invalid:any[]=[
      ...[undefined,'bad','',null,42,{},[id]].map(invite=>({action:'invitation-decline',invite})),
      ...['connection-remove','block','unblock','stop-inclusion','allow-inclusion','group-delete','suggestion-confirm','suggestion-dismiss'].flatMap(action=>[{action},{action,id:'account-string'},{action,id:null}]),
      ...['',' ','x'.repeat(61),null,45].map(title=>({action:'group-create',title})),
      {action:'group-rename',id,version:0,title:'Valid'}, {action:'group-rename',id,version:1.5,title:'Valid'},
      {action:'group-rename',id,version:1,title:'x'.repeat(61)}, {action:'group-rename',id:'bad',version:1,title:'Valid'},
      ...[undefined,null,{},['bad'],[id,id],Array.from({length:12},()=>crypto.randomUUID())].map(members=>({action:'group-set-members',id,version:1,members})),
      {action:'group-set-members',id,version:'1',members:[]}, {action:'group-set-members',id:'bad',version:1,members:[]},
      {action:'targets-list',mealId:'bad'}, {action:'targets-set',mealId:id,targets:[id,id]},
      {action:'targets-set',mealId:id,targets:Array.from({length:12},()=>crypto.randomUUID())}, {action:'targets-set',mealId:id},
      {action:'report',reason:'made-up'}, {action:'report',reason:'spam',text:'x'.repeat(501)},
      {action:'report',mealId:id,reason:'unknown'},
      ...['bad','',null,42,{},[id]].map(invite=>({action:'report',reason:'spam',invite})),
      ...[{id,mealId:id2},{id,invite:id2},{mealId:id,invite:id2},{id,mealId:id2,invite:id}]
        .map(reference=>({action:'report',reason:'spam',...reference})),
      {action:'report',reason:'spam',text:5}, {action:'report',reason:'spam',id:'bad'}, {action:'report',reason:'spam',mealId:null},
      ...[0,true,'1',null,2].map(connect=>({action:'join',invite:id,connect})),
    ];
    for(const input of invalid) {
      const count:number=calls.length;
      assert.equal((await call(input)).status,400,JSON.stringify(input));
      assert.equal(calls.length,count,'Invalid payload reached RPC: '+JSON.stringify(input));
    }
    rpcResult={id};
    await call({action:'join',invite:id,connect:1,account:'SPOOF'});
    assert.deepEqual(calls.at(-1)!.body.payload,{invite:id,connect:1});
    await call({action:'join',invite:id});assert.deepEqual(calls.at(-1)!.body.payload,{invite:id});
    const details={title:'Dinner',location:'City',duration:90,times:['2099-12-25T19:00:00.000Z'],restaurants:[],guests:[],attending:[],status:'Unbooked',selectedTime:'',restaurant:''};
    for (const input of [{targets:['bad']},{targets:[id,id]},{targets:null},{groups:'bad'},
      {groups:Array.from({length:51},()=>crypto.randomUUID())}]) {
      const count:number=calls.length;
      assert.equal((await call({action:'create',details,...input})).status,400);
      assert.equal(calls.length,count);
    }
    await call({action:'create',details,targets:[id],groups:[id2]});
    assert.equal(calls.at(-1)!.rpc,'meal_planner_action');
    assert.deepEqual(calls.at(-1)!.body.payload.targets,[id]);assert.deepEqual(calls.at(-1)!.body.payload.groups,[id2]);
    assert(!('targets' in calls.at(-1)!.body.payload.details));assert(!('groups' in calls.at(-1)!.body.payload.details));
    for(const action of ['create','manage']) {
      const pending=jobs.length,reads=photoReads.length;
      const photoPlanId=crypto.randomUUID();
      rpcResult={id:photoPlanId};
      const saved=await call({action,...(action==='manage'?{id:photoPlanId,version:1}:{}),details:{...details,restaurants:['Typed Table']}});
      assert.deepEqual(saved,{status:200,body:{id:photoPlanId}});
      await Promise.all(jobs.slice(pending));
      assert(jobs.length>pending);
      assert(photoReads.slice(reads).includes('id,version,details'),'Missing background photo lookup on '+action);
    }
    rpcResult={id};
    rememberedMicrosoft=true;
    await call({action:'create',details,targets:[id]});
    assert.equal(calls.at(-1)!.rpc,'meal_microsoft_action');assert.deepEqual(calls.at(-1)!.body.payload.targets,[id]);
    rpcResult={error:'This invite is unavailable.'};
    const blocked=await call({action:'join',invite:id,connect:1});
    const blockedText=responseText;
    const unknown=await call({action:'join',invite:id2,connect:1});
    assert.deepEqual(blocked,unknown);assert.equal(blocked.status,409);
    assert.equal(blockedText,responseText);assert.equal(responseText,'{"error":"This invite is unavailable."}');
    rpcResult={error:'selection_unavailable'};
    assert.deepEqual(await call({action:'targets-set',mealId:id,targets:[id2]}),{status:409,body:rpcResult});
    const invalidDiets=[{action:'diet-save',tags:['unknown'],note:'',consentVersion:1},
      {action:'diet-save',tags:['vegan','vegan'],note:'',consentVersion:1},
      {action:'diet-save',tags:['vegan'],note:'x'.repeat(201),consentVersion:1},
      {action:'diet-save',tags:[],note:''},{action:'diet-save',tags:[],note:'',consentVersion:2},
      {action:'diet-get-other',account:'SPOOF'}];
    for(const input of invalidDiets) {
      const before:number=calls.length;
      assert.deepEqual(await call(input),{status:409,body:{error:'unavailable'}});
      assert.equal(calls.length,before);
    }
    assert.deepEqual(await call({action:'dinner-diets',mealId:'bad'}),{status:200,body:[]});
    rpcResult=true;
    const allowed=['vegetarian','vegan','pescatarian','halal','kosher','gluten-free','dairy-free'];
    assert.equal((await call({action:'places',city:'Toronto',food:'Italian',dietTerms:allowed,
      name:'PRIVATE_DIET_NAME',note:'PRIVATE_DIET_NOTE',tags:['nut-allergy']})).status,200);
    assert.deepEqual(placesQueries.at(-1),{textQuery:'Italian in Toronto '+allowed.join(' '),includedType:'restaurant',pageSize:20});
    assert.equal((await call({action:'places',city:'Toronto',food:'x'.repeat(100),dietTerms:allowed})).status,200);
    assert.equal((await call({action:'places',city:'Toronto',food:'x'.repeat(101),dietTerms:allowed})).status,400);
    const beforeQueries=placesQueries.length, beforeRPC=calls.length;
    for(const dietTerms of [['nut-allergy'],['shellfish-allergy'],['PRIVATE_DIET_NAME'],['PRIVATE_DIET_NOTE'],['Vegan'],['vegan','vegan'],[null],{},null,'vegan']) {
      assert.deepEqual(await call({action:'places',city:'Toronto',food:'',dietTerms}),{status:409,body:{error:'unavailable'}});
    }
    assert.equal(calls.length,beforeRPC,'Invalid terms do not consume quota');
    assert.equal(placesQueries.length,beforeQueries,'Invalid terms never reach Google');
    failRPC=true;
    assert.deepEqual(await call({action:'invitation-decline',invite:id2}),
      {status:503,body:{error:'The request is unavailable. Please retry.'}});
    assert.deepEqual(await call({action:'notifications-list'}),{status:503,body:{error:'The request is unavailable. Please retry.'}});
    assert.equal((await call({action:'connections-list'})).status,503);
    assert.deepEqual(logs,[]);
    const failedDeletion=await call(deletion);
    assert.deepEqual(failedDeletion,{status:503,body:{error:'Could not delete your account. Please try again.'}});
    assert.deepEqual(logs,[['Account deletion failed','UNAVAILABLE']]);
  } finally {
    await Promise.allSettled(jobs);
    globalThis.fetch=originalFetch;Deno.serve=originalServe;Deno.env.get=originalEnvGet;
    Object.assign(console,originalConsole);(globalThis as any).EdgeRuntime=originalRuntime;
  }
});

