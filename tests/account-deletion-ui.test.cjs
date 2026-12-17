const test = require('node:test');
const assert = require('node:assert/strict');
const {plannerPage} = require('./helpers/planner-page.cjs');
const {baseMeal, first, renderDinner} = require('./helpers/dinner-render.cjs');

test('Settings opens a deletion confirmation only for a signed-in account', async () => {
  const page=await plannerPage();
  assert.doesNotMatch(page.root.innerHTML,/Delete my account/);
  page.open(); assert.equal(page.panel.open,false);
  page.signIn();
  const account = page.root.innerHTML.match(/<section [^>]*data-settings-section="account">([\s\S]*?)<\/section>/)[1];
  assert.match(account,/data-action="delete-account">Delete my account/);
  page.open();
  for (const term of ['profile','diet','place lists','friend connections','private groups','notifications','calendar connections',
    'every device','hosted dates','The host has removed the app.','kept anonymously','cannot be undone','Type DELETE']) {
    assert.ok(page.panel.innerHTML.includes(term),term);
  }
  assert.match(page.panel.innerHTML,/class="delete-account-confirm" disabled/);
  for (const value of ['', 'delete', 'DELET', ' DELETE', 'DELETE ']) {
    page.type(value); assert.equal(page.confirm.disabled,true);
    page.submit(); assert.equal(page.requests.length,0);
  }
  page.type('DELETE'); assert.equal(page.confirm.disabled,false);
  page.type(''); assert.equal(page.confirm.disabled,true);
  page.click('close'); assert.equal(page.panel.open,false);
  assert.equal(page.requests.length,0); assert.equal(page.run('credential'),'session-A');
});

test('deletion is single-submit and clears both Enkai sessions, drafts, legacy places and account caches', async () => {
  let finish;
  const page = await plannerPage(() => new Promise(resolve => {finish=resolve;}));
  page.signIn(); page.open();
  const otherStorage = {'mesa-demo-nocturne':'{"ballot":["old-place"]}','mesa-demo-editorial':'{}','mesa-demo-social':'{}',
    'mesa-draft-test-poll':'["old-place"]','mesa-live-test-poll-cached-1':'["old-place"]','mesa-live-test-poll-cached-2':'[]',
    'another-app':'keep'};
  for (const [key,value] of Object.entries({'nocturne-planner-session':'saved-session',
    'enkai-signin-hint':JSON.stringify({provider:'google', hint:'old@example.test', at:1}),
    'enkai-private-places-v1':'{"version":1,"importChunks":[{"id":"old-import"}],"lists":[{"places":[{"name":"Old place"}]}]}',
    'nocturne-planner-preview-v1':'{"wishes":[{"name":"Old place"}]}','mesa-favorites':'["old-place"]',
    'nocturne-beyond-saved':'["old-place"]','nocturne-ontario-saved':'["old-place"]',
    'enkai-guide-imported-v1:account-A':'{"mesa-favorites:old-place":true}',
    'enkai-guide-imported-v1:account-B':'{"nocturne-beyond-saved:old-place":true}',
    'enkai-planning-preferences-v1':'{}','enkai-recent-connections-v1':'{}','enkai-calendar-offer-seen':'1',
    ['enkai-dashboard-v1:' + 'a'.repeat(32)]:'saved dashboard', ['enkai-dashboard-v1:' + 'b'.repeat(32)]:'older dashboard',
    ...otherStorage})) page.localStorage.setItem(key,value);
  for (const key of ['enkai-tab-session','enkai-plan-draft','enkai-response-draft','nocturne-microsoft-flow',
    'enkai-dashboard-v1:' + 'c'.repeat(32), 'enkai-dashboard-v1:' + 'd'.repeat(32)]) page.sessionStorage.setItem(key,'saved');
  page.run(`state.busy.push({start:'old'}); state.meals=[{id:'old'}]; activeMeal=state.meals[0];
    socialData.groups=[{title:'Old group'}]; notificationItems=[{id:'old'}]; agentChecks.set('old',{});
    calendarAccount={connections:[{email:'old'}]}; accountPlaces.data.lists=[{name:'Old list'}];`);
  page.type('DELETE'); page.submit(); page.submit();
  assert.equal(page.confirm.disabled,true);
  let cancelBlocked=false;
  page.panel.emit('cancel',{preventDefault(){cancelBlocked=true;}});
  assert.equal(cancelBlocked,true);
  assert.deepEqual(page.requests,[{body:{action:'delete-account',confirm:'DELETE'},authorization:'Bearer session-A'}]);
  assert.equal(page.run('credential'),'session-A');
  finish(Response.json({ok:true}));
  await new Promise(setImmediate);
  assert.equal(page.run('credential'),''); assert.equal(page.run('view'),'dashboard');
  assert.equal(page.panel.open,false); assert.match(page.root.innerHTML,/Get started/);
  assert.equal(page.notice.textContent,'Your Enkai account was deleted.');
  assert.deepEqual(Object.fromEntries(page.localStorage.values),{...otherStorage,'enkai-explicit-signout':'1'});
  assert.equal(page.sessionStorage.values.size,0);
  assert.equal(page.run('state.busy.length + state.meals.length + socialData.groups.length + notificationItems.length + agentChecks.size + accountPlaces.data.lists.length'),0);
  assert.equal(page.run('calendarAccount'),null);
  page.run('syncGuideSaves()'); assert.equal(page.run('deviceImportData().count'),0);
  page.signIn(); assert.equal(page.run('privateImportMarkup()'),'');
});

test('initial sign-in loads cannot reopen the planner after account deletion', async () => {
  for (const delayedAction of ['calendar-status','list','lists-get']) {
    let reached, release;
    const waiting = new Promise(resolve => { reached=resolve; });
    const page=await plannerPage(async ({action}) => {
      if (action === delayedAction) {
        reached();
        await new Promise(resolve => { release=resolve; });
        if (action==='list') throw Error('Old session ended');
      }
      return Response.json(action === 'list' ? [] : action==='lists-get' ? {account:'old',lists:[]} : {ok:true});
    });
    page.signIn();
    const startup=page.run('finishSignIn()');
    await waiting;
    page.open(); page.type('DELETE'); page.submit();
    await new Promise(setImmediate);
    assert.equal(page.notice.textContent,'Your Enkai account was deleted.');
    const count=page.requests.length;
    release(); await startup;
    assert.equal(page.requests.length,count,delayedAction);
    assert.equal(page.run('credential'),''); assert.equal(page.panel.open,false);
    assert.equal(page.notice.textContent,'Your Enkai account was deleted.');
  }
});

test('network errors, a rejected session and malformed successes keep the account signed in for retry',async () => {
  for (const fail of [() => {throw Error('private error');}, () => Response.json({error:'private database detail'},{status:401}),
    () => Response.json({error:'private database detail'},{status:500}), () => Response.json({})]) {
    let retry=false;
    const page=await plannerPage(() => retry ? Response.json({ok:true}) : fail());
    page.signIn(); page.open(); page.type('DELETE'); page.submit();
    await new Promise(setImmediate);
    assert.equal(page.run('credential'),'session-A'); assert.equal(page.panel.open,true);
    assert.equal(page.confirm.disabled,false); assert.equal(page.dialogNotice.textContent,'Couldn’t delete your account. Please try again.');
    retry=true; page.submit(); await new Promise(setImmediate);
    assert.equal(page.notice.textContent,'Your Enkai account was deleted.');
  }
});

test('retained dinners hide stale host controls and preserve guest voting and RSVP', () => {
  const meal = baseMeal({hostRemoved:true,organizer:true,hostName:'OldHost',agentResult:{status:'works'}});
  const poll = renderDinner(meal), final = renderDinner({...meal,selectedTime:first,restaurant:'Cedar'});
  for (const html of [poll,final]) {
    assert.match(html,/The host has removed the app\./);
    assert.doesNotMatch(html,/OldHost|data-form="manage"|data-action="cancel-dinner"|data-agent-card|data-social-targets|share-card/);
    assert.match(html,/data-form="respond"/);
  }
  assert.match(poll,/Save availability/); assert.match(final,/Save RSVP/);
  assert.match(final,/Calendar invitations for this dinner are no longer synced/);
  assert.doesNotMatch(final,/Confirming Going accepts/);
  assert.match(renderDinner({...meal,cancelled:true}),/The host has removed the app\./);
  assert.match(renderDinner({...meal,selectedTime:'2020-01-01T19:00:00Z'}),/The host has removed the app\./);
});

test('invitation landings and chat previews omit the removed host and explain what happened', async () => {
  const page=await plannerPage();
  for (const cancelled of [true,false]) {
    page.run(`invite='retained'; invitationPreview={title:'Dinner',hostRemoved:true,hostName:'OldHost',cancelled:${cancelled}};`);
    const landing=page.run('invitationLanding()');
    assert.match(landing,/The host has removed the app\./); assert.doesNotMatch(landing,/OldHost|become connections/);
    if (!cancelled) assert.match(landing,/Sign in to join/);
    const {invitationResponse} = await import('../preview-service/core.mjs');
    const preview = await invitationResponse('https://app.example/i?code=ERERERERQRGBEREREREREQ','WhatsApp',async (_,options)=>
      Response.json(JSON.parse(options.body).action==='preview'?{title:'Dinner',hostRemoved:true,hostName:'OldHost',cancelled}:{photo:null}));
    const html=await preview.text();
    assert.match(html,/The host has removed the app\./); assert.doesNotMatch(html,/OldHost|Contact your host/);
  }
});
