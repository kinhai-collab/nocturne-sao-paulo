const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {escape,loadMealLabels}=require('./helpers/dinner-render.cjs');
const source=fs.readFileSync('planner-notifications.js','utf8');
const id=n=>String(n).padStart(8,'0')+'-1111-4111-8111-111111111111';
const row=n=>({id:id(n),kind:'invited',snapshot:{title:'Supper',hostFirstName:'Chloe'},createdAt:'2026-12-01',readAt:null});
const plain=v=>JSON.parse(JSON.stringify(v));
function harness(responses={}) {
  const calls=[],screens=[],events={},intervals=new Map(),messages=[],profileLabels=[];
  let nextTimer=0;
  const badge={hidden:true,textContent:''},bell={hidden:true,querySelector:()=>badge};
  const panel={open:false};
  const ctx=vm.createContext({Intl,Date,escape,credential:'session-A',
    socialPersonLabel:(name,handle,options)=>{profileLabels.push({name,handle,options:plain(options)});return '<span>'+escape(name)+'</span>';},
    socialId:v=>typeof v==='string'&&/^[a-f0-9-]{36}$/.test(v),state:{meals:[]},panel,
    document:{hidden:false,querySelector:()=>bell,addEventListener:(n,f)=>events[n]=f},
    window:{addEventListener:(n,f)=>events[n]=f},
    setInterval:(f,ms)=>{const timer=++nextTimer;intervals.set(timer,{f,ms});return timer;},clearInterval:n=>intervals.delete(n),
    show:(title,html)=>{screens.push({title,html});panel.open=true;},message:s=>messages.push(s),
    openFriendsGroups:()=>screens.push({friends:true}),openInvitation:invite=>screens.push({invite}),
    refresh:async()=>{calls.push({action:'list'});ctx.state.meals=[{id:'meal'}];},mealDetails:meal=>screens.push({meal}),
    socialRequest:async(action,payload={})=>{
      const session=ctx.credential;
      calls.push({action,payload:plain(payload)});
      const response=responses[action]??({
        'notifications-count':{unread:12},'notifications-read':{unread:2},'notifications-read-all':{unread:0},
        'notifications-list':{items:Array.from({length:30},(_,i)=>row(i+1)),hasMore:true,unread:32},
        'notification-open':{mealId:'meal'},
      })[action];
      const result=typeof response==='function'?await response(payload):response;
      if(session!==ctx.credential)throw Error('session_changed');
      return result;
    },
  });
  loadMealLabels(ctx);
  vm.runInContext(source,ctx);
  return {ctx,calls,screens,events,intervals,messages,badge,bell,profileLabels,read:code=>vm.runInContext(code,ctx)};
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('invitation and cancellation rows pair the existing first name with its authorized photo',async()=>{
  const items=[{...row(1),hostProfile:id(80)}, {...row(2),kind:'cancelled',hostProfile:id(80)},
    {...row(3),kind:'cancelled',snapshot:{title:'Removed host'}},
    {...row(4),snapshot:{title:'Legacy',hostFirstName:'person@example.test'}}, {...row(5),kind:'reminder'}];
  const h=harness({'notifications-list':{items}});
  await h.ctx.openNotifications();
  assert.deepEqual(h.profileLabels,Array.from({length:2},()=>({name:'Chloe',handle:id(80),options:{preserveLabel:true}})));
  assert.match(h.screens.at(-1).html,/Your host cancelled Removed host/);
  assert.doesNotMatch(h.screens.at(-1).html,/@|example.test/);
});

test('NT1/NT2: every kind has exactly the approved copy and no private fields',()=>{
  const h=harness();
  const snapshot={title:'Supper',hostFirstName:'Chloe',time:'2026-12-02T00:00:00Z',timeZone:'America/Toronto',restaurant:'Cedar',
    guests:['PRIVATE_GUEST'],attendance:'going',diet:'vegan',note:'PRIVATE_NOTE',preferences:'PRIVATE_PREFERENCE',count:987};
  const expected={invited:'Chloe invited you to Supper',plan_set:'Supper is set: Dec 1, 7:00 PM EST at Cedar. RSVP is open.',
    time_changed:'Supper moved to Dec 1, 7:00 PM EST',place_changed:'Supper is now at Cedar',cancelled:'Chloe cancelled Supper',
    reminder:'Tomorrow: Supper at 7:00 PM EST, Cedar',suggestions:'You have new connection suggestions from past dates',
    suggestions_expiring:'Some connection suggestions expire next week'};
  for(const [kind,copy] of Object.entries(expected)) {
    const text=h.ctx.notificationCopy(kind,snapshot);
    assert.equal(text,copy,kind);
    assert.doesNotMatch(text,/\d+\s*(people|guests?|members?|responses?|attendees?)|\b(going|declined|available|free|busy|hasn't)\b|PRIVATE_|987|vegan/i);
    if(!['invited','cancelled'].includes(kind))assert.doesNotMatch(text,/Chloe/);
  }
  assert.equal(h.ctx.notificationCopy('joined',snapshot),'');
  assert.equal(h.ctx.notificationCopy('new_connection',snapshot),'');
  assert.equal(h.ctx.notificationCopy('invited',{...snapshot,title:'Dinner at Cedar',time:'2026-12-01T12:30:00Z'}),
    'Chloe invited you to Breakfast at Cedar');
});

test('NT4/NT5: load, focus and visible 60s polling; badge hides at zero and signed out',async()=>{
  const h=harness();
  h.ctx.startNotifications();await tick();
  assert.equal(h.calls.length,1);assert.equal(h.bell.hidden,false);assert.equal(h.badge.textContent,'9+');
  assert.equal([...h.intervals.values()][0].ms,60000);
  h.events.focus();await tick();assert.equal(h.calls.length,2);
  h.ctx.document.hidden=true;[...h.intervals.values()][0].f();h.events.focus();await tick();assert.equal(h.calls.length,2);
  h.ctx.document.hidden=false;h.events.visibilitychange();await tick();assert.equal(h.calls.length,3);
  for(const unread of [0,1,9,10,100]) {
    h.read('notificationUnread='+unread);h.ctx.paintNotificationBell();
    assert.equal(h.badge.textContent,unread>9?'9+':String(unread||''));assert.equal(h.badge.hidden,unread===0);
  }
  h.ctx.credential='';h.ctx.clearNotifications();h.events.focus();await tick();
  assert.equal(h.intervals.size,0);assert.equal(h.bell.hidden,true);assert.equal(h.badge.hidden,true);assert.equal(h.calls.length,3);
});

test('NT4: 30/page, Show more, only shown IDs read and Mark all read',async()=>{
  const h=harness({'notifications-list':({offset})=>({items:Array.from({length:offset?2:30},(_,i)=>row(offset+i+1)),hasMore:!offset})});
  await h.ctx.openNotifications();
  assert.deepEqual(h.calls[0],{action:'notifications-list',payload:{offset:0}});
  assert.equal(h.calls[1].action,'notifications-read');assert.equal(h.calls[1].payload.ids.length,30);
  assert.match(h.screens.at(-1).html,/Show more/);assert.equal(h.badge.textContent,'2');
  await h.ctx.notificationAction('notifications-more','',{disabled:false});
  assert.deepEqual(h.calls[2],{action:'notifications-list',payload:{offset:30}});
  assert.deepEqual(h.calls[3],{action:'notifications-read',payload:{ids:[id(31),id(32)]}});
  assert.equal(h.read('notificationItems.length'),32);assert.doesNotMatch(h.screens.at(-1).html,/Show more/);
  await h.ctx.notificationAction('notifications-read-all','',{});
  assert.equal(h.calls.at(-1).action,'notifications-read-all');assert.equal(h.badge.hidden,true);
});

test('NT4: target access checked; invitation navigation never joins; failures are neutral',async()=>{
  for(const target of [{mealId:'meal'},{invite:id(99)},{screen:'suggestions'}]) {
    const h=harness({'notification-open':target});
    await h.ctx.notificationAction('notification-open',id(1),{});
    assert(target.mealId?h.screens.at(-1).meal:target.invite?h.screens.at(-1).invite:h.screens.at(-1).friends);
    assert(!h.calls.some(c=>c.action==='join'));
  }
  for(const failure of [()=>{throw Error('unavailable');},()=>{throw Error('offline');},{}]) {
    const h=harness({'notification-open':failure});
    await h.ctx.notificationAction('notification-open',id(1),{});
    assert.equal(h.screens.at(-1).html,'<p>This date is no longer available</p>');
  }
});

test('NT4/NT6: snapshots are escaped and late account responses are discarded',async()=>{
  const h=harness({'notifications-list':{items:[{...row(1),snapshot:{title:'<img onerror=x>',hostFirstName:'<script>'}}],hasMore:false}});
  await h.ctx.openNotifications();assert.doesNotMatch(h.screens.at(-1).html,/<img|<script>/);assert.match(h.screens.at(-1).html,/&lt;img/);
  let finish;
  const late=harness({'notifications-list':()=>new Promise(resolve=>{finish=resolve;})});
  const pending=late.ctx.openNotifications();late.ctx.clearNotifications();late.ctx.credential='session-B';
  finish({items:[row(1)],hasMore:false});await pending;
  assert.equal(late.read('notificationItems.length'),0);assert(!late.calls.some(c=>c.action==='notifications-read'));
  assert.doesNotMatch(source,/localStorage|sessionStorage/);
});

test('NT5/NT7: browser JavaScript has no push or email delivery; notification code has no outside transport',()=>{
  // Browser source includes every root JS and every local script referenced by HTML.
  const files=new Set(fs.readdirSync('.').filter(name=>name.endsWith('.js')));
  function visit(dir) {
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      if(entry.name.startsWith('.')||['preview-service','node_modules','native'].includes(entry.name))continue;
      const name=path.join(dir,entry.name);
      if(entry.isDirectory())visit(name);
      else if(name.endsWith('.html'))for(const match of fs.readFileSync(name,'utf8').matchAll(/<script[^>]+src=["']([^"']+)/g)) {
        if(/^(https?:|\/\/)/.test(match[1]))continue;
        const script=path.resolve(path.dirname(name),match[1].split('?')[0]);
        if(fs.existsSync(script))files.add(script);
      }
    }
  }
  visit('.');
  for(const file of files)assert.doesNotMatch(fs.readFileSync(file,'utf8'),/serviceWorker|PushManager|new\s+Notification\s*\(|sendMail|sendEmail|send_mail|send_email|nodemailer|emailjs|sendgrid|resend\.com|smtpjs/i,file);
  assert.doesNotMatch(source,/\bfetch\s*\(|WebSocket|EventSource|\.channel\s*\(|https?:\/\//);
  assert.match(fs.readFileSync('planner.js','utf8'),/Notifications appear only in Enkai\. We don't send email or push\./);
});

test('DI6/cache: privacy covers each change and every versioned HTML asset uses the new version',()=>{
  const privacy=fs.readFileSync('privacy.html','utf8');
  for(const pattern of [/Last updated December 17, 2026/,/less than seven days old/,/up to 60 recently resolved photo links/,
    /up to three days within the same sign-in session/,/60 days/,/other people’s availability, answers or attendance/,
    /private to the host/,/30 days after the dinner/,/Place lists.*readable only by you/,/one-time Move/,
    /Signed-out lists stay on the device/,/only hosts of upcoming dinners you have joined.*by name/,
    /kept until you remove them/,/never names, allergies or notes/])assert.match(privacy,pattern);
  const html=fs.readFileSync('planner.html','utf8');
  assert.match(html,/time-preferences\.js\?v=20261219/);assert.match(html,/planner-notifications\.js\?v=20261219/);
  const files=fs.readdirSync('.').filter(f=>f.endsWith('.html')).concat(fs.readdirSync('invite').filter(f=>f.endsWith('.html')).map(f=>'invite/'+f));
  for(const file of files)for(const [,version] of fs.readFileSync(file,'utf8').matchAll(/\?v=(\d+)/g))assert.equal(version,'20261219',file);
  assert.match(fs.readFileSync('scripts/build_invite_previews.py','utf8'),/v=20261219/);
});
