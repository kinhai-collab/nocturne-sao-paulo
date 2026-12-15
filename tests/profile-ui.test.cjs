const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {planner, section} = require('./helpers/dinner-render.cjs');
const {settingsHelpers, wireSettingsToggles} = require('./helpers/settings-sections.cjs');

const profileScript = fs.readFileSync('planner-profile.js', 'utf8');
const escapeScript = section(planner, 'const escape =', '\nconst format =');
const flags = {ai_signals: true, ai_recommend: true, ai_explanations: true};
const sample = {name: 'Rae Lee', initials: 'RL', color: '#375650', source: 'initials', url: null, bio: 'I love lime.',
  showBio: false, gravatarEnabled: false};
function fixture(overrides = {}) {
  const calls = [], listeners = {}, selectors = new Map();
  let stored = {...sample};
  const context = vm.createContext({URL, Blob, credential: 'session-A', socialEpoch: 0,
    document: {addEventListener(type, handle, capture) { listeners[type] = {handle, capture}; }},
    socialRequest: async (action, body) => {
      calls.push({action, body});
      if (action === 'profile-save') stored = {...stored, ...body};
      return {profile: {...stored}};
    }, ...overrides});
  const ui = vm.runInContext([escapeScript, settingsHelpers, profileScript, 'plannerProfile'].join('\n'), context);
  const container = {isConnected: true, closest: () => null, querySelector: selector => {
    if (!selectors.has(selector)) selectors.set(selector, {});
    return selectors.get(selector);
  }};
  return {ui, calls, listeners, context, container, field: container.querySelector};
}
const png = new Blob([Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])], {type: 'image/png'});

test('renders escaped names with a fixed-size photo, tries fallbacks once in order and shows permitted bio only on request', () => {
  const {ui, listeners} = fixture();
  const profile = {...sample, name: 'Rae <Lee>', url: 'https://images.example/upload',
    fallbackUrls: ['javascript:alert(1)', 'https://images.example/provider', 'https://images.example/gravatar?d=404']};
  const html = ui.person('rae@example.test', profile);
  assert.match(html, /alt="Profile photo of Rae &lt;Lee&gt;"/);
  assert.match(html, /width="36" height="36"/);
  const css = fs.readFileSync('planner.css', 'utf8');
  const badgeStyle = css.match(/\.profile-avatar\s*\{([^}]+)\}/)[1];
  assert.match(badgeStyle, /\bwidth:\s*36px\b/);
  assert.match(badgeStyle, /\bheight:\s*36px\b/);
  assert.match(css, /\.profile-avatar img\s*\{[^}]*position:\s*absolute/);
  assert.match(html, /RL<\/span>/);
  assert.doesNotMatch(html, /javascript:|I love lime|rae@example/);
  assert.match(ui.person('', profile, {showBio: true}), /I love lime/);
  assert.doesNotMatch(ui.person('', sample), /<img/);
  const fallbackData = html.match(/data-fallbacks="([^"]+)"/)[1].replaceAll('&quot;', '"');
  const image = {matches: () => true, dataset: {fallbacks: fallbackData}, remove() { this.removed = true; }};
  const onError = listeners.error.handle;
  assert.equal(listeners.error.capture, true, 'Image load errors do not bubble');
  onError({target: image});
  assert.equal(image.src, 'https://images.example/provider');
  onError({target: image});
  assert.equal(image.src, 'https://images.example/gravatar?d=404');
  onError({target: image});
  assert.equal(image.removed, true);
});

test('host first-name views keep their label, alt and initials, and legacy email-only identities use a neutral label', () => {
  const {ui} = fixture();
  const profile = {...sample, url:'https://images.example/photo'};
  const markup = ui.person('Rae', profile, {preserveLabel:true});
  assert.match(markup, /alt="Profile photo of Rae"/);
  assert.match(markup, />R<\/span>/);
  assert.doesNotMatch(markup, /Lee|RL/);
  const legacy = {...profile, name:'private@example.test', initials:'PR'};
  const neutral = ui.person('private@example.test', legacy);
  assert.match(neutral, /alt="Profile photo of Enkai member"/);
  assert.match(neutral, />EM<\/span>/);
  assert.doesNotMatch(neutral, /private|example\.test|>PR</);
  assert.equal(ui.label('Rae', legacy), 'Rae');
  assert.equal(ui.label('private@example.test', profile, {preserveLabel:true}), 'Enkai member');
  assert.match(ui.person('Rae Lee', {...sample, initials: {}}), />RL<\/span>/);
});

test('validates source size and format before decoding, crops centrally and checks actual encoder output', async () => {
  let allocations = 0, released = 0, crop, mode = 'webp', failDecode = false;
  const encodes = [];
  const canvas = {getContext: () => ({fillRect() {}, drawImage(...args) { crop = args.slice(1); }}),
    toBlob(done, mime, quality) {
      encodes.push({mime, quality});
      const type = mode === 'jpeg' && mime === 'image/webp' ? 'image/png' : mime;
      done(new Blob([new Uint8Array(mode === 'large' || quality > 0.72 ? 102401 : 102400)], {type}));
    }};
  const {ui} = fixture({document: {addEventListener() {}, createElement: () => canvas},
    URL: {createObjectURL() { allocations++; return 'blob:test'; }, revokeObjectURL() { released++; }},
    Image: class { naturalWidth = 600; naturalHeight = 400;
      set src(_) { if (failDecode) this.onerror(); else this.onload(); } }});
  await assert.rejects(ui.transformPhoto({size: 5 * 1024 * 1024 + 1}), /5 MB/);
  await assert.rejects(ui.transformPhoto(new Blob(['pretend image'], {type: 'image/png'})), /Choose a JPEG/);
  await assert.rejects(ui.transformPhoto(new Blob(['0000ftypavif0000avifmif1'])), /Choose a JPEG/);
  assert.equal(allocations, 0);
  const result = await ui.transformPhoto(png);
  assert.deepEqual(crop, [100, 0, 400, 400, 0, 0, 256, 256]);
  assert.deepEqual([canvas.width, canvas.height, result.type, result.size], [256, 256, 'image/webp', 102400]);
  assert.deepEqual(encodes.map(x => x.quality), [0.88, 0.72]);
  mode = 'jpeg';
  assert.equal((await ui.transformPhoto(png)).type, 'image/jpeg');
  mode = 'large';
  await assert.rejects(ui.transformPhoto(png), /too large after resizing/);
  failDecode = true;
  await assert.rejects(ui.transformPhoto(new Blob(['0000ftypheic0000mif1'])), /Try a JPEG or PNG/);
  assert.equal(released, allocations);
});

test('Account shows a quiet note when the profile is unavailable and recovers on the next visit', async () => {
  for (const unavailable of [
    () => { throw Object.assign(Error('conflict'), {status: 409}); },
    () => { throw Object.assign(Error('unavailable'), {status: 503}); },
    () => { throw TypeError('offline'); },
    () => ({profile: null})
  ]) {
    const {ui, container, context, field} = fixture({socialRequest: unavailable});
    await ui.settings(container);
    assert.match(container.innerHTML, /role="status">Profile photos aren't available right now</);
    assert.doesNotMatch(container.innerHTML, /<img|role="alert"/);
    context.socialRequest = async () => ({profile: sample});
    await ui.settings(container);
    assert.equal(field('textarea').value, sample.bio);
  }
});

test('unavailable profile writes keep Account edits and report the outage inline', async () => {
  const {ui, context, field, container} = fixture({
    document: {addEventListener() {}, createElement: () => ({
      getContext: () => ({fillRect() {}, drawImage() {}}),
      toBlob: (done, mime) => done(new Blob(['photo'], {type: mime}))
    })},
    Image: class { naturalWidth = 256; naturalHeight = 256; set src(_) { this.onload(); } },
    FileReader: class { readAsDataURL() { this.result = 'data:image/webp;base64,AAAA'; this.onload(); } }
  });
  await ui.settings(container);
  const bio = field('textarea'), file = field('[data-photo]');
  bio.value = 'My unsaved bio'; bio.oninput();
  file.files = [png];
  const calls = [];
  context.socialRequest = async action => {
    calls.push(action);
    if (action === 'profile-remove') return {profile: null};
    throw TypeError('offline');
  };
  for (const edit of [field('[data-save]').onclick, file.onchange, field('[data-remove-photo]').onclick]) {
    await edit();
    assert.equal(field('[data-profile-status]').textContent, "Profile photos aren't available right now");
    assert.equal(bio.value, 'My unsaved bio');
    assert.equal(field('[data-save]').disabled, false);
  }
  assert.deepEqual(calls, ['profile-save', 'profile-upload', 'profile-remove']);
});

test('manual bio survives permission, photo settings and visibility changes and clears only on request', async () => {
  const {ui, calls, container, field} = fixture();
  await ui.settings(container);
  const bio = field('textarea'), draft = field('[data-draft]'), share = field('[data-share]'), gravatar = field('[data-gravatar]');
  assert.equal(bio.value, sample.bio);
  assert.equal(share.checked, false);
  assert.equal(gravatar.checked, false);
  assert.equal(draft.disabled, true);
  for (const caps of [
    {flags, consent: 'declined', learningEnabled: true},
    {flags, consent: 'granted', learningEnabled: false},
    {flags: {...flags, ai_explanations: false}, consent: 'granted', learningEnabled: true}
  ]) {
    ui.preferences(caps);
    await draft.onclick();
    assert.equal(draft.disabled, true);
  }
  bio.value = '🍋'.repeat(281); bio.oninput();
  assert.equal(Array.from(bio.value).length, 280);
  assert.equal(field('#bio-count').textContent, '280 of 280 characters');
  gravatar.checked = true;
  await gravatar.onchange();
  share.checked = true;
  await share.onchange();
  assert.equal(Array.from(bio.value).length, 280);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{action:'profile-get'},
    {action:'profile-save',body:{gravatarEnabled:true}}, {action:'profile-save',body:{showBio:true}}]);
  await field('[data-save]').onclick();
  assert.equal(calls.at(-1).body.bio, bio.value);
  await field('[data-clear]').onclick();
  assert.equal(bio.value, '');
  assert.equal(calls.at(-1).body.bio, '');
});

test('generation is explicit, never auto-saves, and leaves edits intact on failure, consent change, clear or account change', async () => {
  const {ui, context, calls, field, container} = fixture();
  const caps = {flags, consent:'granted', learningEnabled:true};
  await ui.settings(container); ui.preferences(caps);
  assert.deepEqual(calls.map(x => x.action), ['profile-get']);
  const previous = context.socialRequest, bio = field('textarea'), button = field('[data-draft]');
  let finish, draftCalls = 0;
  context.socialRequest = (action, payload) => {
    if (action !== 'ai-bio-draft') return previous(action, payload);
    assert.equal(payload, undefined);
    draftCalls++;
    return new Promise(resolve => { finish = resolve; });
  };
  let pending = button.onclick();
  await button.onclick();
  assert.equal(draftCalls, 1);
  bio.value = 'I prefer tea.'; bio.oninput();
  finish({draft:'I like curry.'}); await pending;
  assert.equal(bio.value, 'I prefer tea.');
  pending = button.onclick(); finish({draft:null}); await pending;
  assert.equal(bio.value, 'I prefer tea.');
  pending = button.onclick(); finish({draft:'Too much '.repeat(50)}); await pending;
  assert.equal(bio.value, 'I prefer tea.');
  pending = button.onclick(); finish({draft:'I like curry.'}); await pending;
  assert.equal(bio.value, 'I like curry.');
  assert.deepEqual(calls.map(x => x.action), ['profile-get']);
  // A page repaint reads the saved profile again and restores only the user's own edit.
  await ui.settings(container);
  assert.equal(bio.value, 'I like curry.');
  pending = button.onclick();
  ui.preferences({...caps, consent:'declined'}); ui.preferences(caps);
  finish({draft:'Stale.'}); await pending;
  assert.equal(bio.value, 'I like curry.');
  pending = button.onclick();
  await field('[data-clear]').onclick();
  finish({draft:'Stale.'}); await pending;
  assert.equal(bio.value, '');
  pending = button.onclick();
  context.credential = 'session-B'; context.socialEpoch++; ui.clear();
  finish({draft:'Stale.'}); await pending;
  assert.equal(bio.value, '');
});

let chromium;
try { ({chromium} = require('playwright')); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
test('offline mobile browser crops a wide source, saves only the encoded JPEG/WebP and removes it', {
  skip: !chromium && 'Playwright is unavailable', timeout: 60000
}, async () => {
  const browser = await chromium.launch({headless: true, channel: process.env.ENKAI_TEST_BROWSER || undefined,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND']});
  try {
    const page = await browser.newPage({viewport: {width: 375, height: 812}, offline: true, serviceWorkers: 'block'});
    await page.route('**/*', route => route.abort());
    await page.setContent(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'">
      <main><section data-settings-section="account"><h2>Account</h2><div class="stack" data-account-profile></div><div data-account-info></div></section></main>`);
    await page.addStyleTag({content: fs.readFileSync('planner.css', 'utf8')});
    await page.addScriptTag({content: [escapeScript, settingsHelpers, profileScript, fs.readFileSync('planner-social.js', 'utf8'),
      fs.readFileSync('planner-ai.js', 'utf8')].join('\n')});
    await page.evaluate(wireSettingsToggles);
    await page.evaluate(async sample => {
      window.credential = 'test-session'; window.provider = 'google'; window.calls = [];
      let stored = {...sample}, learning = true;
      const caps = {flags:{ai_signals:true, ai_recommend:true, ai_explanations:true}, consent:'declined', learningEnabled:true};
      window.api = async (action, body) => {
        calls.push({action, body});
        if (action === 'account-info') return {provider, linked:false, email:null, aiCapabilities:caps};
        if (action === 'ai-profile-get') return {learningEnabled:learning, items:[]};
        if (action === 'ai-profile-set') { learning = body.learningEnabled; return {ok:true}; }
        if (action === 'ai-consent-set') { caps.consent = body.status; return {ok:true}; }
        if (action === 'ai-bio-draft') return {draft:'I enjoy mint.'};
        if (action === 'profile-upload') stored.source = 'upload';
        if (action === 'profile-remove') stored.source = 'initials';
        return {profile:{...stored}};
      };
      await Promise.all([plannerProfile.settings(document.querySelector('[data-account-profile]')),
        loadAccountInfo(document.querySelector('[data-account-info]'))]);
    }, sample);
    const raw = await page.evaluate(() => {
      const source = document.createElement('canvas'); source.width = 600; source.height = 200;
      const ctx = source.getContext('2d');
      ctx.fillStyle = 'blue'; ctx.fillRect(0, 0, 600, 200);
      ctx.fillStyle = 'red'; ctx.fillRect(200, 0, 200, 200);
      return source.toDataURL('image/png').split(',')[1];
    });
    await page.getByLabel('Profile photo', {exact:true}).setInputFiles({name:'test.png', mimeType:'image/png', buffer:Buffer.from(raw, 'base64')});
    await page.getByText('Photo updated.', {exact:true}).waitFor();
    const result = await page.evaluate(async () => {
      const {mime, data} = calls.find(call => call.action === 'profile-upload').body;
      const bytes = Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], {type:mime}));
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 256;
      const ctx = canvas.getContext('2d'); ctx.drawImage(bitmap, 0, 0);
      return {mime, size:bytes.length, width:bitmap.width, height:bitmap.height,
        edge:[...ctx.getImageData(2, 128, 1, 1).data], fits:document.documentElement.scrollWidth <= innerWidth};
    });
    assert.match(result.mime, /^image\/(webp|jpeg)$/);
    assert.deepEqual([result.width, result.height, result.fits], [256, 256, true]);
    assert.ok(result.size <= 102400 && result.edge[0] > 240 && result.edge[2] < 15);
    await page.getByRole('button', {name:'Remove photo'}).click();
    await page.getByText('Uploaded photo removed.', {exact:true}).waitFor();
    assert.equal(await page.getByRole('button', {name:'Remove photo'}).count(), 0);
    const generate = page.getByRole('button', {name:'Regenerate draft'});
    assert.equal(await generate.isDisabled(), true);
    const bio = page.getByRole('textbox', {name:'About my food tastes'});
    await bio.fill('I enjoy noodles.');
    await page.getByRole('button', {name: /Restaurant explanations/}).click();
    await page.getByRole('button', {name:'Change permission'}).click();
    await page.getByRole('button', {name:'Allow', exact:true}).click();
    assert.equal(await generate.isEnabled(), true);
    await page.getByRole('button', {name: /Your taste profile/}).click();
    await page.getByRole('switch', {name:'Learn from my restaurant choices'}).uncheck();
    await page.getByText(/Learning is off\. You can delete/).waitFor();
    assert.equal(await generate.isDisabled(), true);
    assert.equal(await bio.inputValue(), 'I enjoy noodles.');
    await page.getByRole('switch', {name:'Learn from my restaurant choices'}).check();
    await page.getByText('Learning is on.', {exact:true}).waitFor();
    await generate.click();
    await page.getByText('Draft ready. Edit or save your bio.', {exact:true}).waitFor();
    assert.equal(await bio.inputValue(), 'I enjoy mint.');
    assert.deepEqual(await page.evaluate(() => calls.filter(c => ['ai-bio-draft','profile-save'].includes(c.action)).map(c => c.action)), ['ai-bio-draft']);
  } finally { await browser.close(); }
});

// Read the actual badge and its lookup attributes from each view's rendered markup.
function renderedProfileSlots(markup) {
  const badges = /<span (data-profile-(?:handle|invite)="[^"]+" data-profile-label="[^"]*"[^>]*)>(<span class="profile-person">[\s\S]*?<\/span><\/span>)<\/span>/g;
  return Array.from(markup.matchAll(badges), ([, attributes, innerHTML]) => ({
    innerHTML, isConnected: true,
    dataset: {
      profileLabel: /data-profile-label="([^"]*)"/.exec(attributes)[1],
      profileHandle: /data-profile-handle="([^"]*)"/.exec(attributes)?.[1],
      profileInvite: /data-profile-invite="([^"]*)"/.exec(attributes)?.[1],
    },
    hasAttribute: name => attributes.split(' ').includes(name),
  }));
}

test('connections, attendees, polls and invitations keep their legacy names and initials when profile reads fail or return no match', async () => {
  const {baseMeal, dashboardHarness, first, mobile, renderDinner} = require('./helpers/dinner-render.cjs');
  const connection = '00000001-1111-4111-8111-111111111111', inviteCode = '00000002-1111-4111-8111-111111111111';
  const poll = baseMeal({hostName:'Robin Hale', hostProfile:'self'});
  const h = dashboardHarness([poll], {view:'polls'});
  let now = h.Date.now();
  h.Date = class extends h.Date { static now() { return now; } };
  const messages = [], requests = [];
  const profile = {...sample, url:'https://images.example/photo'};
  let failAction, outcome;
  Object.assign(h, {
    URL, endpoint:'https://planner.invalid', provider:'google', savedSession:()=>null,
    panel:{querySelector:()=>null}, message:text=>messages.push(text),
    invitationPreview:{title:'Dinner', hostName:'Kimi'}, invite:inviteCode, inviteError:'', dinnerPhotoMarkup:()=>'',
    fetch:async (_url, {body}) => {
      const {action} = JSON.parse(body);
      requests.push(action);
      if (action === failAction) {
        if (outcome === 'network') throw new TypeError('offline');
        if (outcome === 'empty') return Response.json({handles:{}, profiles:{}, profile:null});
        return Response.json({error:'lookup unavailable'}, {status:outcome});
      }
      const responses = {
        'connections-list':[{id:connection,name:'Alex Jin'}], 'groups-list':[],
        'invitations-list':[{invite:inviteCode, hostName:'Kimi', title:'Dinner'}],
        'profile-invite-handles':{handles:{[inviteCode]:connection}},
        'profile-get':{profile}, 'profile-list':{profiles:{[connection]:profile}},
      };
      return Response.json(responses[action]);
    },
  });
  h.document.addEventListener = () => {};
  vm.runInContext(profileScript + '\n' + fs.readFileSync('planner-social.js','utf8'), h);
  vm.runInContext(section(planner, 'async function api(', '\nasync function refresh('), h);
  vm.runInContext(section(mobile, 'function invitationLanding()', '\nfunction betaInviteLink('), h);
  await h.loadSocialChoices();
  await h.loadSocialInvitations(()=>false);
  const attendee = renderDinner(baseMeal({organizer:false, selectedTime:first, restaurant:'Cedar',
    attendanceResponses:[{name:'Mara Diaz', attendance:'going', profileHandle:connection}]}), false,
    {credential:h.credential, plannerProfile:vm.runInContext('plannerProfile',h)});
  for (const [view, markup, name, initials, actions] of [
    ['Connections', h.friendsGroupsMarkup(), 'Alex Jin', 'AJ', ['profile-list']],
    ['Going attendees', attendee, 'Mara Diaz', 'MD', ['profile-list']],
    ['Poll', h.card(poll,'poll'), 'Robin', 'R', ['profile-get']],
    ['Next Up', h.card({...poll, selectedTime:first, restaurant:'Cedar'},'next-up'), 'Robin', 'R', ['profile-get']],
    ['Invitation landing', h.invitationLanding(), 'Kimi', 'K', ['profile-invite-handles','profile-list']],
    ['Dashboard invitations', h.invitationsMarkup(), 'Kimi', 'K', ['profile-invite-handles','profile-list']],
  ]) {
    const slots = renderedProfileSlots(markup);
    // Dinner details show the same profile in the summary and expanded roster.
    assert.equal(slots.length, view === 'Going attendees' ? 2 : 1, view);
    const [slot] = slots, legacy = slot.innerHTML;
    assert.ok(legacy.includes('>'+name+'</span>') && legacy.includes('>'+initials+'</span>'), view);
    assert.doesNotMatch(legacy, /<img|profile-bio/);
    const container = {querySelectorAll:()=>slots};
    for (const action of actions) {
      for (const failure of [401, 409, 503, 'network', 'empty']) {
        // The same slot may already have a photo or a connection bio from a successful read.
        now += 120_000;
        failAction = undefined;
        await h.loadSocialProfiles(container);
        for (const badge of slots) assert.match(badge.innerHTML, /<img/, view);
        if (view === 'Connections') assert.match(slot.innerHTML, /I love lime/);
        requests.length = 0;
        now += 120_000;
        failAction = action;
        outcome = failure;
        await h.loadSocialProfiles(container);
        const scenario = [view, action, failure].join(' / ');
        assert.deepEqual(requests, actions.slice(0, actions.indexOf(action) + 1), scenario);
        for (const badge of slots) assert.equal(badge.innerHTML, legacy, scenario);
        assert.equal(h.credential, 'session', scenario);
        assert.deepEqual(messages, [], scenario);
      }
    }
  }
});
