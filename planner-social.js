'use strict';

// Social records and selections live only in memory, never in meal details or drafts.
let socialEpoch = 0;
let accountInfoCache = null;
let socialProfileCache = null;
const profileCacheTtl = 120_000; // Avatar URLs are signed for 300 seconds.
const profileChanges = new Set(['profile-save', 'profile-remove', 'profile-upload', 'connection-remove', 'block', 'unblock', 'join', 'suggestion-confirm']);
let socialData = { connections: [], groups: [], blocks: [], invitations: [], suggestions: [], optedOut: false, suggestionStatusLoaded: false, loaded: false };
let socialPickers = new WeakMap();
let socialConfirmation = null;
let connectionReceipt = null;
let socialReport = null;
let savedPeopleView = null;
let decliningInvitations = new Set();
let invitationRevision = 0;
const socialSelectionError = "Some people can't be added right now.";
const socialConnectionCopy = 'When someone joins a date from your link, you two become connections. Either of you can remove this any time.';
const socialGroupCopy = "Only you can see your groups. People are never told which groups they're in.";
const socialId = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const socialName = value => typeof value === 'string' ? value.slice(0,100) : '';
function socialPeople(rows) {
  return (Array.isArray(rows)?rows:[]).filter(row=>socialId(row?.id)).map(row=>{
    const name = socialName(row.name);
    return {id:row.id, name:typeof plannerProfile === 'undefined' ? (name.includes('@') ? 'Enkai member' : name) : plannerProfile.label(name, null)};
  }).sort((a,b)=>a.name.localeCompare(b.name));
}

// Only handles issued for this viewer can identify people. Typed names and
// anonymous invitation previews get an initials badge without a profile lookup.
function socialPersonLabel(name, handle, {inviteCode, showBio = false, preserveLabel = false} = {}) {
  if (typeof plannerProfile === 'undefined') return escape(name);
  name = plannerProfile.label(name, null);
  const label = plannerProfile.person(name, null);
  if (!credential) return label;
  const reference = socialId(handle) || handle === 'self' ? 'data-profile-handle="'+handle+'"' :
    socialId(inviteCode) ? 'data-profile-invite="'+inviteCode+'"' : '';
  return reference ? '<span '+reference+' data-profile-label="'+escape(name)+'"'+
    (showBio ? ' data-include-bio' : '')+(preserveLabel ? ' data-preserve-label' : '')+'>'+label+'</span>' : label;
}

function profileEntry(cache, key) {
  const entry = cache.get(key);
  if (entry && !entry.pending && Date.now() - entry.at >= profileCacheTtl) {
    cache.delete(key);
    return;
  }
  return entry;
}

function fillProfileCache(cache, keys, readBatch) {
  const missing = [], requests = new Set();
  for (const key of new Set(keys)) {
    const entry = profileEntry(cache, key);
    if (!entry) missing.push(key);
    else if (entry.pending) requests.add(entry.pending);
  }
  for (let offset = 0; offset < missing.length; offset += 50) {
    const batch = missing.slice(offset, offset + 50);
    const at = Date.now();
    const pending = readBatch(batch).then(values => {
      for (const key of batch) cache.set(key, {value: values[key], at});
    }).catch(() => {
      // Keep legacy labels on a failed read and retry on the next render.
      for (const key of batch) cache.delete(key);
    });
    for (const key of batch) cache.set(key, {pending});
    requests.add(pending);
  }
  return Promise.all(requests);
}

async function loadSocialProfiles(container, {cachedOnly = false} = {}) {
  if (!credential || typeof plannerProfile === 'undefined' || !container) return;
  const slots = [...container.querySelectorAll('[data-profile-handle], [data-profile-invite]')];
  if (!slots.length) return;
  if (socialProfileCache?.session !== credential) {
    socialProfileCache = {session: credential, invites: new Map(), profiles: new Map()};
  }
  const cache = socialProfileCache;
  const current = () => cache === socialProfileCache && cache.session === credential;
  const loadSelf = () => fillProfileCache(cache.profiles, ['self'], async () =>
    ({self: (await socialRequest('profile-get')).profile}));
  const self = !cachedOnly && slots.some(slot => slot.dataset.profileHandle === 'self') ? loadSelf() : null;
  const invites = slots.map(slot => slot.dataset.profileInvite).filter(socialId);
  if (!cachedOnly) await fillProfileCache(cache.invites, invites, async invites =>
    (await socialRequest('profile-invite-handles', {invites})).handles);
  if (!current()) return;
  const handleOf = slot => slot.dataset.profileHandle || profileEntry(cache.invites, slot.dataset.profileInvite)?.value;
  const handles = slots.map(handleOf);
  if (!cachedOnly) await Promise.all([
    self || (handles.includes('self') && loadSelf()),
    fillProfileCache(cache.profiles, handles.filter(socialId), async connectionIds =>
      (await socialRequest('profile-list', {connectionIds})).profiles),
  ]);
  if (!current()) return;
  for (const slot of slots) {
    if (slot.isConnected) {
      slot.innerHTML = plannerProfile.person(slot.dataset.profileLabel, profileEntry(cache.profiles, handleOf(slot))?.value,
        {showBio: slot.hasAttribute('data-include-bio'), preserveLabel: slot.hasAttribute('data-preserve-label')});
    }
  }
}

// Diet data is fetched for the current view only, never attached to meals,
// drafts, social choices or persistent browser storage.
const dietTypes = ['vegetarian','vegan','pescatarian','halal','kosher','gluten-free','dairy-free'];
const dietLabels = {'vegetarian':'Vegetarian','vegan':'Vegan','pescatarian':'Pescatarian','halal':'Halal','kosher':'Kosher','gluten-free':'Gluten-free','dairy-free':'Dairy-free','nut-allergy':'Nut allergy','shellfish-allergy':'Shellfish allergy'};
const dietHeading = '<h3>Diet &amp; allergies</h3>';
const removeDietButton = '<button type="button" data-action="diet-remove">Remove my diet</button>';
function dietCardMarkup(inSettings = false) {
  const loading = '<p role="status">Loading your diet settings…</p>';
  if (inSettings) return '<div class="stack" data-own-diet data-settings-diet>'+loading+'</div>';
  return '<section class="card stack" data-own-diet>'+dietHeading+loading+'</section>';
}
function dietSettingsSummary(diet) {
  const labels = (diet?.tags || []).map(tag => dietLabels[tag]).filter(Boolean);
  if (labels.length > 2) return labels.length+' preferences';
  return labels.join(', ') || (diet?.note ? 'Diet note saved' : 'Not set');
}
function paintOwnDiet(container, diet, submitted) {
  const inSettings = container.hasAttribute?.('data-settings-diet');
  if (inSettings) {
    setSettingsSummary(container, dietSettingsSummary(diet));
    const form = container.querySelector('[data-form="diet-save"]');
    if (form) {
      // Keep edits made while a save or a refresh from another open copy was in flight.
      const submittedTags = submitted?.getAll('dietTag');
      for (const box of form.querySelectorAll('[name="dietTag"]')) {
        const checked = Boolean(diet?.tags?.includes(box.value));
        if (box.checked === (submittedTags ? submittedTags.includes(box.value) : box.defaultChecked)) box.checked = checked;
        box.defaultChecked = checked;
      }
      const note = form.elements.dietNote;
      if (note.value === (submitted ? submitted.get('dietNote') : note.defaultValue)) note.value = diet?.note || '';
      note.defaultValue = diet?.note || '';
      const remove = form.querySelector('[data-action="diet-remove"]');
      if (!diet) remove?.remove();
      else if (!remove) form.querySelector('[data-diet-status]').insertAdjacentHTML('beforebegin', removeDietButton);
      return;
    }
  }
  container.innerHTML=(inSettings?'':dietHeading)+'<form class="stack" data-form="diet-save">'+
    '<fieldset><legend>Optional preferences</legend><div class="row">'+Object.entries(dietLabels).map(([tag,label])=>
      '<label class="option pill"><input type="checkbox" name="dietTag" value="'+tag+'" '+(diet?.tags?.includes(tag)?'checked':'')+'><span>'+label+'</span></label>').join('')+'</div></fieldset>'+
    '<label>Note (optional, up to 200 characters)<textarea name="dietNote" maxlength="200">'+escape(diet?.note||'')+'</textarea></label>'+
    '<p>Your host will see this, with your name, for dates you\'ve joined. Other guests won\'t.</p>'+
    '<button type="submit">Save and share with my hosts</button>'+
    (diet?removeDietButton:'')+'<p data-diet-status role="status"></p></form>';
}
async function loadOwnDiet(container) {
  if(!container||!credential)return;
  const read = container.dietRead = Symbol();
  try {
    const result=await socialRequest('diet-get');
    if(container.isConnected && container.dietRead === read)paintOwnDiet(container,result.diet);
  } catch(error) {
    if(error.message==='session_changed'||!container.isConnected||container.dietRead!==read)return;
    const inSettings = container.hasAttribute?.('data-settings-diet');
    if (inSettings && container.querySelector('[data-form="diet-save"]')) return;
    container.innerHTML=(inSettings?'':dietHeading)+'<p>Couldn’t load your diet settings.</p><button type="button" data-action="diet-retry">Try again</button>';
  }
}
async function saveOwnDiet(form, remove = false) {
  const container=form.closest('[data-own-diet]');
  if(!container||form.dataset.saving)return;
  const values=new FormData(form);
  const note=String(values.get('dietNote')||'');
  if(!remove&&note.length>200)return;
  form.dataset.saving='true';
  form.querySelectorAll('button').forEach(button=>button.disabled=true);
  try {
    const result=await socialRequest(remove?'diet-remove':'diet-save',remove?{}:{tags:values.getAll('dietTag'),note,consentVersion:1});
    if(!container.isConnected)return;
    delete container.dietRead;
    paintOwnDiet(container,remove?null:result.diet,values);
    container.querySelector('[data-diet-status]').textContent=remove?'Your diet has been removed.':'Your diet is saved and shared with your hosts.';
    // Other open copies are re-read from the account, never from a meal payload.
    for(const other of document.querySelectorAll('[data-own-diet]'))if(other!==container)loadOwnDiet(other);
  } catch(error) {
    if(error.message!=='session_changed'&&container.isConnected)form.querySelector('[data-diet-status]').textContent='Couldn’t save your diet settings. Try again.';
  } finally {
    delete form.dataset.saving;
    form.querySelectorAll('button').forEach(button=>button.disabled=false);
  }
}
async function loadDinnerDiets(meal, container) {
  if(!meal.organizer||!container||!credential)return;
  try {
    const rows=await socialRequest('dinner-diets',{mealId:meal.id});
    if(!container.isConnected||!Array.isArray(rows)||!rows.length)return;
    container.innerHTML='<h3>Diets</h3><p>Confirm allergies directly with the restaurant.</p>'+rows.map(row=>
      '<article><h4>'+socialPersonLabel(row.name,row.profileHandle)+'</h4><p>'+escape((row.tags||[]).map(tag=>dietLabels[tag]||'').filter(Boolean).join(', '))+'</p>'+
      (row.note?'<p>'+escape(row.note)+'</p>':'')+'</article>').join('');
    container.hidden=false;
    loadSocialProfiles(container);
  } catch { /* A denied or failed lookup never exposes roster information. */ }
}
function mountDietSearch(container, meal) {
  if(!container||!meal?.organizer||!credential)return;
  // Retain only allowed terms on this control, never the returned names/notes.
  container.dietReady=(async()=>{
    try {
      const rows=await socialRequest('dinner-diets',{mealId:meal.id});
      if(!container.isConnected||!Array.isArray(rows)||!rows.length)return;
      const terms=dietTypes.filter(term=>rows.some(row=>row.tags?.includes(term)));
      container.dietTerms=terms;
      container.innerHTML='<label class="option pill"><input type="checkbox" data-consider-diets checked><span>Consider guests\' diets</span></label>'+
        '<small data-diet-including>Including: '+escape(terms.join(', ')||'no diet-type terms')+'</small>';
      const toggle=container.querySelector('[data-consider-diets]');
      toggle.addEventListener('change',()=>{container.querySelector('[data-diet-including]').hidden=!toggle.checked;});
    } catch { /* No control unless the host-only lookup succeeded. */ }
  })();
}
async function dietSearchPayload(form) {
  const container=form.querySelector('[data-diet-search]');
  if(!container)return {};
  await container.dietReady;
  const terms=container.dietTerms;
  return container.querySelector('[data-consider-diets]')?.checked&&terms?.length?{dietTerms:terms.filter(term=>dietTypes.includes(term))}:{};
}

function clearSocialData() {
  if (typeof clearDinnerPhotos === 'function') clearDinnerPhotos();
  if (typeof plannerProfile !== 'undefined') plannerProfile.clear();
  if (typeof plannerAi !== 'undefined') plannerAi.clear();
  if(typeof clearNotifications==='function')clearNotifications();
  socialEpoch++;
  accountInfoCache = null;
  socialProfileCache = null;
  socialData = { connections: [], groups: [], blocks: [], invitations: [], suggestions: [], optedOut: false, suggestionStatusLoaded: false, loaded: false };
  socialPickers = new WeakMap();
  socialConfirmation = null;
  connectionReceipt = null;
  socialReport = null;
  savedPeopleView = null;
  decliningInvitations = new Set();
}
function accountInfoMarkup(info = null) {
  const method = (info?.provider || provider) === 'microsoft' ? 'Microsoft' : 'Google';
  const otherMethod = method === 'Google' ? 'Microsoft' : 'Google';
  const identity = info?.email ? 'Signed in as ' + escape(info.email) + ' with ' + method : 'Signed in with ' + method;
  const link = info?.linked ? '<p>Also linked: ' + otherMethod + '</p>' :
    '<button data-action="link-' + otherMethod.toLowerCase() + '">Link ' + otherMethod + ' account</button>';
  return '<p>' + identity + '</p>' + link;
}
async function readAccountInfo() {
  const session = credential;
  if (!session) return;
  if (accountInfoCache?.session !== session) {
    accountInfoCache = {session, request: api('account-info', {includeAiCapabilities: true})};
  }
  const current = accountInfoCache;
  try {
    const info = await current.request;
    if (credential !== session || current !== accountInfoCache) return;
    if (!['google', 'microsoft'].includes(info?.provider) || typeof info.linked !== 'boolean' ||
        (info.email !== null && typeof info.email !== 'string')) {
      accountInfoCache = null;
      return;
    }
    return info;
  } catch {
    // Keep the provider-only Settings card, and retry on the next visit.
    if (current === accountInfoCache) accountInfoCache = null;
  }
}
async function loadAccountInfo(container) {
  if (!container) return;
  const session = credential, epoch = socialEpoch;
  const info = await readAccountInfo();
  if (!info || session !== credential || epoch !== socialEpoch || !container.isConnected) return;
  container.innerHTML = accountInfoMarkup(info);
  if ((info.email || info.name) && container.closest?.('[data-settings-section]')) {
    setSettingsSummary(container, info.email || info.name);
  }
  if (info.aiCapabilities) plannerAi.settings(container, info.aiCapabilities);
}
async function socialRequest(action, payload = {}) {
  if(!credential)throw Error('session_changed');
  const epoch=socialEpoch, session=credential;
  let result;
  try {result=await api(action,payload);}
  catch(error) {
    if(epoch!==socialEpoch || session!==credential || !credential)throw Error('session_changed');
    throw error;
  }
  if(epoch!==socialEpoch || session!==credential || !credential) throw Error('session_changed');
  // Account edits and relationship changes can immediately change visible photos and bios.
  if (profileChanges.has(action)) socialProfileCache = null;
  return result;
}
async function loadSocialChoices(force = false, canApply) {
  if(!credential)return false;
  if(socialData.loaded&&!force)return true;
  const account = socialData;
  try {
    const [connections,groups]=await Promise.all([socialRequest('connections-list'),socialRequest('groups-list')]);
    if(account!==socialData || (canApply && !canApply()))return false;
    socialData.connections=socialPeople(connections);
    socialData.groups=(Array.isArray(groups)?groups:[]).filter(g=>socialId(g.id)).map(g=>({id:g.id,title:socialName(g.title).slice(0,60),version:Number.isSafeInteger(g.version)&&g.version>=1?g.version:1,members:socialPeople(g.members)}));
    socialData.loaded=true;
    return true;
  } catch { return false; }
}
function invitationsMarkup() {
  if(!credential||!socialData.invitations.length)return '';
  return '<section class="meal-group invitations"><h2>Invitations</h2><div class="stack">'+socialData.invitations.map(item=>
    '<article class="card row spread"><p>'+socialPersonLabel(item.hostName,null,{inviteCode:item.invite})+' invited you · '+escape(planDisplayTitle(item))+'</p><button data-action="social-open-invite" data-id="'+escape(item.invite)+'">Open</button></article>').join('')+'</div></section>';
}
async function loadSocialInvitations(canRender, canApply, justDeclined) {
  if(!credential)return false;
  const account = socialData;
  const revision = invitationRevision;
  try {
    const rows=await socialRequest('invitations-list');
    if(account!==socialData || (canApply && !canApply()))return false;
    // A list read started before a confirmed decline can still include it.
    if(revision!==invitationRevision)return true;
    socialData.invitations=(Array.isArray(rows)?rows:[]).filter(row=>socialId(row.invite)&&row.invite!==justDeclined).map(row=>({invite:row.invite,hostName:socialName(row.hostName),title:socialName(row.title)}));
    if(!canRender || canRender())render();
    return true;
  } catch { return false; }
}
function socialButton(action, id, label) {
  return '<button type="button" data-action="social-'+action+'" data-id="'+escape(id)+'">'+escape(label)+'</button>';
}

function savedPeopleMarkup() {
  if (!credential) return '<section class="card stack saved-people-prompt"><h2>Your connections</h2><p>Sign in to see your connections, invitations and saved groups.</p><button type="button" class="primary" data-action="choose-signin">Sign in</button></section>';
  return '<div class="saved-people stack" data-saved-people><p role="status">Loading your people…</p></div>';
}

function savedConnectionMarkup(person) {
  const name = person.name;
  return '<details class="saved-connection"><summary>'+socialPersonLabel(name, person.id, {showBio:true})+'</summary>'+
    '<div class="row saved-connection-actions">'+socialButton('plan-with', person.id, 'Set up a date')+
    socialButton('connection-remove', person.id, 'Remove')+socialButton('block', person.id, 'Block')+
    socialButton('report', person.id, 'Report')+'</div></details>';
}

function savedInvitationCards() {
  if (!socialData.invitations.length) return '';
  return '<h2>Date invitations</h2>'+socialData.invitations.map(item =>
    '<article class="card row spread saved-invitation"><strong>'+escape(planDisplayTitle(item))+'</strong><div class="row">'+
    socialButton('open-invite', item.invite, 'Open invitation')+socialButton('decline-invite', item.invite, 'Decline')+'</div></article>'
  ).join('');
}

function savedPeopleContent([choices, invites, suggestions]) {
  const inviteFriend = '<button type="button" class="primary" data-action="social-invite-friend">Invite a friend</button>';
  const invitations = '<section class="stack saved-people-section" data-people-invitations>'+(invites ? savedInvitationCards() : '')+'</section>';
  const connections = '<section class="stack saved-people-section"><div class="row spread"><h2>Connections</h2>'+inviteFriend+'</div>'+
    (choices ? (socialData.connections.length ? '<div class="card saved-connection-list">'+socialData.connections.map(savedConnectionMarkup).join('')+'</div>' :
      '<div class="card stack"><h3>No connections yet</h3><p>'+socialConnectionCopy+'</p></div>') : '')+'</section>';
  const groups = choices ? '<section class="stack saved-people-section"><div class="row spread"><h2>Saved groups</h2>'+
    socialButton('home', '', 'Manage groups')+'</div>'+
    (socialData.groups.length ? '<ul class="card saved-group-list">'+socialData.groups.map(group=>
      '<li>'+escape(group.title)+'</li>').join('')+'</ul>' : '<p class="muted">Save a group to invite the same people again.</p>')+'</section>' : '';
  const retry = choices && invites && suggestions ? '' : '<div class="card row spread"><p role="status">Some people or invitations couldn’t be loaded.</p>'+
    socialButton('retry-people', '', 'Try again')+'</div>';
  return invitations + connections + (suggestions ? suggestedPeopleMarkup(true) : '') + groups + retry;
}

function mountSavedPeople(container, refresh = false) {
  if (!container || !credential) {
    savedPeopleView = null;
    return;
  }
  // Keep open disclosures, hydrated profile badges and pending reads across
  // routine planner renders. Leaving People or signing out ends this visit.
  if (!refresh && savedPeopleView?.session === credential) {
    if (container !== savedPeopleView.container) container.replaceWith(savedPeopleView.container);
    return savedPeopleView.ready;
  }
  const visit = savedPeopleView = {container, session:credential};
  const current = () => savedPeopleView === visit && visit.session === credential;
  visit.ready = Promise.all([
    loadSocialChoices(true, current), loadSocialInvitations(() => false, current), loadSocialSuggestions(current)
  ]).then(async status => {
    if (!current() || !container.isConnected) return;
    container.innerHTML = savedPeopleContent(status);
    await loadSocialProfiles(container);
  });
  return visit.ready;
}

function inviteFriend() {
  if (!credential) return;
  const hosted = state.meals.filter(meal=>meal.organizer && !meal.cancelled &&
    (!meal.selectedTime || Date.parse(meal.selectedTime) >= Date.now()));
  show('Invite a friend', '<div class="stack"><p>'+socialConnectionCopy+'</p>'+
    (hosted.length ? '<h3>Open a date to share its invitation</h3>'+hosted.map(meal=>
      '<button type="button" data-action="meal" data-id="'+escape(meal.id)+'">'+escape(planDisplayTitle(meal))+'</button>').join('') : '')+
    '<button type="button" class="primary" data-action="new">Set up a date</button></div>');
}
function friendsGroupsMarkup() {
  return '<div class="stack social-screen">'+suggestionsMarkup()+'<section class="stack"><h3>My connections</h3><p>'+socialConnectionCopy+'</p>'+socialData.connections.map(person=>
    '<details class="social-person"><summary>'+socialPersonLabel(person.name,person.id,{showBio:true})+'</summary><div class="row">'+
    socialButton('connection-remove',person.id,'Remove')+socialButton('block',person.id,'Block')+socialButton('report',person.id,'Report')+
    socialButton('stop-inclusion',person.id,"Stop inclusion in "+person.name+"'s saved groups")+socialButton('allow-inclusion',person.id,'Allow again')+'</div><small>They won’t be notified.</small></details>').join('')+
    (!socialData.connections.length?'<p class="muted">No connections yet.</p>'+(!socialData.suggestions.length||socialData.optedOut?'<button type="button" data-action="new">Set up a date</button>':''):'')+'</section><section class="stack"><h3>Saved groups</h3><p>'+socialGroupCopy+' Groups are made from your connections.</p>'+
    socialData.groups.map(group=>'<div class="social-group stack"><h4>'+escape(group.title)+'</h4><div class="row">'+socialButton('group-members',group.id,'Edit people')+socialButton('group-rename',group.id,'Rename')+socialButton('group-delete',group.id,'Delete')+'</div></div>').join('')+
    (!socialData.groups.length?'<p class="muted">Save a group to invite the same people again.</p>':'')+(!socialData.groups.length&&!socialData.connections.length?'<button type="button" data-action="new">Set up a date</button>':socialButton('group-create','','New group'))+'</section><section class="stack"><h3>Blocked</h3><p>Unblocking does not restore the connection.</p>'+
    socialData.blocks.map(person=>'<div class="row spread"><span>'+socialPersonLabel(person.name)+'</span>'+socialButton('unblock',person.id,'Unblock')+'</div>').join('')+
    (!socialData.blocks.length?'<p class="muted">No blocked connections.</p>':'')+'</section><section class="stack"><button type="button" data-action="people">Names on this device</button><small>These names stay on this device and are not accounts.</small></section></div>';
}
function suggestionsMarkup() {
  const setting='<section class="stack"><button type="button" role="switch" aria-checked="'+(!socialData.optedOut)+'" data-action="social-suggestions-toggle" '+(!socialData.suggestionStatusLoaded?'disabled':'')+'>Suggest people from my past dates <span aria-hidden="true">· '+(socialData.suggestionStatusLoaded?(socialData.optedOut?'Off':'On'):'Unavailable')+'</span></button></section>';
  return setting+suggestedPeopleMarkup();
}
function suggestedPeopleMarkup(saved = false) {
  if(!socialData.suggestions.length||socialData.optedOut)return '';
  return '<section class="stack saved-people-section">'+(saved?'<h2>People from your past dates</h2>':'<h3>People from your past dates</h3>')+'<p>People you\'ve shared a meal with on Enkai. You\'ll be connected only if you both confirm. They aren\'t notified, and suggestions expire after 90 days.</p>'+socialData.suggestions.map(person=>
    '<div class="row spread"><span>'+socialPersonLabel(person.name)+'</span><div class="row">'+socialButton('suggestion-confirm',person.id,saved?'Connect':'Confirm')+socialButton('suggestion-dismiss',person.id,saved?'Dismiss':'Not now')+'</div></div>').join('')+'</section>';
}
async function loadSocialSuggestions(canApply) {
  const epoch=socialEpoch;
  const [status,rows]=await Promise.allSettled([socialRequest('suggestions-status'),socialRequest('suggestions-list')]);
  if(epoch!==socialEpoch||!credential||(canApply && !canApply()))return false;
  socialData.suggestionStatusLoaded=status.status==='fulfilled'&&typeof status.value?.optedOut==='boolean';
  if(socialData.suggestionStatusLoaded)socialData.optedOut=status.value.optedOut;
  socialData.suggestions=socialData.suggestionStatusLoaded&&rows.status==='fulfilled'&&!socialData.optedOut?socialPeople(rows.value):[];
  return socialData.suggestionStatusLoaded&&rows.status==='fulfilled';
}
async function openFriendsGroups() {
  if(!credential)return;
  const visit = savedPeopleView;
  if (visit && !visit.refreshOnClose) {
    visit.refreshOnClose = true;
    panel.addEventListener('close', () => {
      if (savedPeopleView === visit) mountSavedPeople(visit.container, true);
    }, {once:true});
  }
  show('Friends & groups','<p role="status">Opening friends & groups…</p>');
  const opening=panel.innerHTML;
  const epoch=socialEpoch;
  const choices=await loadSocialChoices(true);
  const suggestions=await loadSocialSuggestions();
  let blocks=false;
  try {socialData.blocks=socialPeople(await socialRequest('blocks-list'));blocks=true;} catch {}
  if(epoch!==socialEpoch||!panel.open||panel.innerHTML!==opening||!credential)return;
  show('Friends & groups',friendsGroupsMarkup()+(!choices||!blocks||!suggestions?'<p role="status">Some lists could not be loaded. Please try again.</p>'+socialButton('home','','Try again'):''));
}
function socialPickerSlot() {
  return credential?'<section class="stack social-picker" data-social-picker><h3>From friends and groups</h3><p role="status">Opening connections…</p></section>':'';
}
function pickerIds(container) { return [...(socialPickers.get(container)?.selected || [])]; }
function planTargets(form) { return pickerIds(form?.querySelector('[data-social-picker]')); }
function planTargetNames(form) {
  const ids=new Set(planTargets(form));
  return socialData.connections.filter(person=>ids.has(person.id)).map(person=>person.name);
}
function recentSocialConnections() {
  const recent = recentConnectionUsage();
  return socialData.connections.filter(person => Number.isFinite(recent[person.id]))
    .sort((a,b) => recent[b.id] - recent[a.id] || a.name.localeCompare(b.name)).slice(0,6);
}
function socialChip(action, id, title, selected) {
  return '<button type="button" class="chip" data-action="social-'+action+'" data-id="'+escape(id)+'" aria-pressed="'+selected+'">'+(action==='pick-person'?socialPersonLabel(title,id):escape(title))+'</button>';
}
function paintSocialPicker(container) {
  const picker=socialPickers.get(container);
  if(!picker)return;
  const focused=container.querySelector(':focus');
  const focusId=focused?.dataset.socialPerson, focusGroup=focused?.dataset.id;
  const {selected,groups}=picker;
  const people=[...socialData.connections,...picker.previous.filter(person=>selected.has(person.id)&&!socialData.connections.some(active=>active.id===person.id))];
  container.innerHTML='<h3>'+(groups?'From friends and groups':'Choose connections')+'</h3><p>Up to 11 people · <strong>'+selected.size+' of 11</strong></p><p class="muted">'+(groups?'Selected people receive an invitation in Enkai. No messages are sent.':'Only active connections can be added.')+'</p>'+
    (groups?'<div class="row filter-chips" aria-label="Your saved groups">'+socialData.groups.map(group=>socialChip('pick-group',group.id,group.title,group.members.length>0&&group.members.every(p=>selected.has(p.id)))).join('')+'</div>'+
      '<div class="row filter-chips" aria-label="Recent connections on this device">'+recentSocialConnections().map(person=>socialChip('pick-person',person.id,person.name,selected.has(person.id))).join('')+'</div>':'')+
    '<div class="stack">'+people.map(person=>'<label class="option"><input type="checkbox" data-social-person="'+escape(person.id)+'" '+(selected.has(person.id)?'checked':selected.size>=11?'disabled':'')+'><span>'+socialPersonLabel(person.name,person.id)+'</span></label>').join('')+'</div>'+
    (!socialData.connections.length?'<p>'+socialConnectionCopy+'</p>':'')+
    (selected.size?socialButton('clear-picker','','Clear selection'):'')+
    '<p data-social-picker-message role="status">'+escape(picker.message || (selected.size>=11?'11 people selected. Remove someone before adding another person.':''))+'</p>';
  if(focusId)container.querySelector('[data-social-person="'+focusId+'"]')?.focus();
  else if(focusGroup)container.querySelector('[data-id="'+focusGroup+'"]')?.focus();
  loadSocialProfiles(container);
}
async function mountSocialPicker(container, ids = [], groups = true, previous = [], defaultGroup = '') {
  if(!container||!credential)return;
  const epoch=socialEpoch;
  const picker={selected:new Set(ids),groups,previous:socialPeople(previous),message:'',ready:false};
  socialPickers.set(container,picker);
  if(!await loadSocialChoices(Boolean(defaultGroup))) {
    if(epoch===socialEpoch)container.innerHTML='<h3>Connections</h3><p>Connections could not be loaded. Please try again.</p>'+socialButton('retry-picker','','Try again');
    return;
  }
  // Restaurant browsing temporarily detaches the wizard's original DOM nodes.
  if(epoch!==socialEpoch)return;
  picker.ready=true;
  const group = groups && defaultGroup && socialData.groups.find(g => g.id === defaultGroup);
  if(group) { selectSocialPeople(container, group.members.map(p=>p.id)); return; }
  paintSocialPicker(container);
}
function selectSocialPeople(container, ids, checked = true) {
  const picker=socialPickers.get(container);
  if(!picker?.ready)return;
  const next=new Set(picker.selected);
  for(const id of ids) {if(checked)next.add(id);else next.delete(id);}
  if(next.size>11)picker.message='You can invite up to 11 people. Remove someone before adding this selection.';
  else {
    if (checked) {
      recordRecentConnections(ids.filter(id=>!picker.selected.has(id)));
    }
    picker.selected=next;picker.message='';
  }
  paintSocialPicker(container);
}
function socialPickerChange(input) {
  selectSocialPeople(input.closest('[data-social-picker]'),[input.dataset.socialPerson],input.checked);
}
function groupTitleForm(group) {
  show(group?'Rename group':'Create group','<form class="stack" data-form="social-title" data-id="'+escape(group?.id||'')+'" data-version="'+(group?.version||'')+'"><p>'+socialGroupCopy+'</p><label>Group name<input name="title" maxlength="60" required value="'+escape(group?.title||'')+'"></label><button type="submit">Save group</button></form>');
}
function groupMembersForm(group) {
  if(!group)return;
  show('People in '+group.title,'<form class="stack" data-form="social-members" data-id="'+escape(group.id)+'" data-version="'+group.version+'"><p>'+socialGroupCopy+'</p><section class="stack social-picker" data-social-picker></section><button type="submit">Save people</button></form>');
  mountSocialPicker(panel.querySelector('[data-social-picker]'),group.members.map(person=>person.id),false,group.members);
}
function socialReceiptMarkup(meal) {
  if(meal.hostRemoved)return '';
  return connectionReceipt?.id===meal.id?'<section class="connection-receipt row spread" role="status"><p>You and '+socialPersonLabel(connectionReceipt.host,meal.hostProfile,{preserveLabel:true})+' are now connections.</p>'+socialButton('dismiss-receipt','','Dismiss')+'</section>':'';
}
function dinnerRosterPeople(meal, targets = []) {
  const {avatars} = goingSummary(meal);
  const people = avatars.filter(person => person.status !== 'Invited');
  if (meal.organizer && !meal.hostRemoved) {
    // A typed name is never an account identifier. Merge only a matching profile handle.
    const answered = new Set(people.map(person => person.handle).filter(Boolean));
    people.push(...targets.filter(person => !person.handle || !answered.has(person.handle)),
      ...avatars.filter(person => person.status === 'Invited'));
  }
  return people;
}
function dinnerRosterMarkup(people) {
  return people.map(({name, handle, status}) =>
    '<li class="dinner-person">'+socialPersonLabel(name,handle,{preserveLabel:status==='Host'})+
    '<span class="dinner-person-status">'+escape(status)+'</span></li>').join('');
}
function dinnerWhoCopy(people) {
  // Summarize precisely the visible roster. Joining the invitation is not a Going RSVP.
  const states = {Host:'going', Going:'going', Maybe:'maybe', [attendanceLabels.declined]:'declined'};
  const counts = {going:0, maybe:0, waiting:0, declined:0};
  for (const person of people) counts[states[person.status] || 'waiting']++;
  const host = people.find(person => person.status === 'Host');
  const name = host && (typeof plannerProfile === 'undefined' ? host.name : plannerProfile.label(host.name, null));
  const note = [name && (name === 'Your host' ? name : name + ' hosting'),
    counts.maybe && counts.maybe + ' maybe', counts.waiting && counts.waiting + ' waiting',
    counts.declined && counts.declined + ' declined'].filter(Boolean).join(' · ');
  const avatars = people.slice(0, 5).map(({name, handle, status}) =>
    '<span class="dinner-who-avatar" data-rsvp="'+(states[status] || 'waiting')+'">'+
    socialPersonLabel(name, handle, {preserveLabel:status === 'Host'})+'</span>');
  if (people.length > avatars.length) avatars.push('<span class="dinner-who-overflow">+'+(people.length - avatars.length)+'</span>');
  return '<strong class="detail-row-title">'+people.length+(people.length === 1 ? ' person' : ' people')+' · '+counts.going+' going</strong>'+
    (note ? '<span class="detail-row-note">'+escape(note)+'</span>' : '')+
    (avatars.length ? '<span class="dinner-who-avatars" aria-hidden="true">'+avatars.join('')+'</span>' : '');
}
function dinnerWhoMarkup(meal) {
  const people = dinnerRosterPeople(meal);
  return `<details class="dinner-glance-who" aria-label="Who’s coming">
    <summary aria-expanded="false">
      <svg class="detail-row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="9" cy="8" r="3.2"/><path d="M3 19c.6-3.3 3-5 6-5s5.4 1.7 6 5"/><circle cx="17" cy="9" r="2.5"/><path d="M16.5 14c2.4.2 4 1.7 4.5 4.5"/></svg>
      <span class="dinner-who-copy">${dinnerWhoCopy(people)}</span>
    </summary>
    <ul class="dinner-roster" aria-label="Participants">${dinnerRosterMarkup(people)}</ul>
  </details>`;
}
function paintDinnerRoster(container, roster, people, cachedOnly = false) {
  roster.innerHTML = dinnerRosterMarkup(people);
  const copy = container.querySelector('.dinner-who-copy');
  if (copy) copy.innerHTML = dinnerWhoCopy(people);
  loadSocialProfiles(container.querySelector('.dinner-glance-who') || roster, {cachedOnly});
}
function repaintDinnerRoster(detail, previousMeal, meal) {
  const roster = detail.querySelector('.dinner-roster');
  if (!roster) return;
  const before = dinnerRosterPeople(previousMeal, roster.dinnerTargets);
  if (!meal.organizer || meal.hostRemoved) delete roster.dinnerTargets;
  const after = dinnerRosterPeople(meal, roster.dinnerTargets);
  if (JSON.stringify(before) !== JSON.stringify(after)) paintDinnerRoster(detail, roster, after, true);
}
function targetsMarkup(meal) {
  return meal.organizer ? '<div class="invited-enkai" data-social-targets></div>' : '';
}
async function loadDinnerTargets(meal) {
  if(!meal.organizer||!credential)return;
  const roster=panel.querySelector('.dinner-roster');
  if(!roster)return;
  const slot=panel.querySelector('[data-social-targets]');
  try {
    const rows=await socialRequest('targets-list',{mealId:meal.id});
    if(!roster.isConnected||activeMeal?.id!==meal.id||!activeMeal.organizer)return;
    const targets=socialPeople(rows);
    const labels={invited:'Invited',joined:'Joined',declined:attendanceLabels.declined};
    const states=new Map((Array.isArray(rows)?rows:[]).map(row=>[row?.id,row?.state]));
    roster.dinnerTargets=targets.map(person=>({name:person.name,handle:person.id,status:labels[states.get(person.id)]||'Invited'}));
    for (const row of Array.isArray(rows)?rows:[]) {
      if (row?.state==='declined' && !row.id) roster.dinnerTargets.push({name:'Enkai member',status:attendanceLabels.declined});
    }
    paintDinnerRoster(panel, roster, dinnerRosterPeople(activeMeal,roster.dinnerTargets));
    if(slot) {
      slot.socialTargets=targets;
      slot.innerHTML=activeMeal.cancelled?'':socialButton('edit-targets','','Change invitations');
    }
  } catch {
    if(slot?.isConnected)slot.innerHTML='<p>Invitations could not be loaded.</p>'+socialButton('retry-targets','','Try again');
  }
}
function editDinnerTargets() {
  if(!activeMeal?.organizer)return;
  const targets=panel.querySelector('[data-social-targets]')?.socialTargets;
  if(!targets)return;
  show('Invited in Enkai','<form class="stack" data-form="social-targets" data-id="'+escape(activeMeal.id)+'"><section class="stack social-picker" data-social-picker></section><button type="submit">Save invitations</button></form>');
  return mountSocialPicker(panel.querySelector('[data-social-picker]'),targets.map(person=>person.id),true,targets);
}
function dinnerReportButton(meal, invitation = false) {
  if(!credential||!meal||meal.hostRemoved||meal.organizer===true||(!invitation&&meal.organizer!==false))return '';
  const reference=invitation?invite:meal.id;
  if(!socialId(reference))return '';
  return socialButton(invitation?'report-invitation':'report-dinner',reference,invitation?'Report this invitation':'Report this '+mealLabel(meal).toLowerCase());
}
function openSocialReport(name, target, invitation = false) {
  if(!credential)return;
  socialReport={name:socialName(name)||'Your host',...target};
  const reasons=[['spam','Spam','Unwanted invitations or junk'],
    ['harassment','Harassment','Abusive, threatening or hateful behaviour'],
    ['impersonation','Impersonation','Pretending to be someone else'],
    ['private_info','Private information',"Shared someone's private details, like an address or phone number"],
    ['other','Other','']];
  show('Report '+socialReport.name+(invitation?"'s invitation":''),
    '<form class="stack" data-form="social-report"><p>'+escape(socialReport.name)+" won't be told that you reported them or who reported them.</p><p>Don't include calendar details.</p>"+
    '<fieldset class="stack"><legend>Reason</legend>'+reasons.map(([code,label,description])=>
      '<label class="option"><input type="radio" name="reason" value="'+code+'" required><span>'+escape(label)+(description?' — '+escape(description):'')+'</span></label>').join('')+'</fieldset>'+
    '<label>Additional information (optional, up to 500 characters)<textarea name="text" maxlength="500" rows="4"></textarea></label><button type="submit">Send report</button></form>');
}
async function submitSocialForm(form, trigger) {
  if(trigger?.disabled)return;
  const data=new FormData(form), id=form.dataset.id, version=Number(form.dataset.version);
  if(trigger)trigger.disabled=true;
  try {
    switch(form.dataset.form) {
      case 'social-title': {
        const title=String(data.get('title')||'').trim();
        if(!title||title.length>60)return;
        await socialRequest(id?'group-rename':'group-create',id?{id,version,title}:{title});
        await openFriendsGroups();break;
      }
      case 'social-members':
        if(!socialPickers.get(form.querySelector('[data-social-picker]'))?.ready)return;
        await socialRequest('group-set-members',{id,version,members:planTargets(form)});
        await openFriendsGroups();break;
      case 'social-targets':
        if(!activeMeal?.organizer||activeMeal.id!==id||!socialPickers.get(form.querySelector('[data-social-picker]'))?.ready)return;
        await socialRequest('targets-set',{mealId:id,targets:planTargets(form)});
        mealDetails(activeMeal);break;
      case 'social-report': {
        const report=socialReport;
        if(!report)return;
        const text=String(data.get('text')||'');
        if(text.length>500)return;
        const reason=String(data.get('reason'));
        if(!['spam','harassment','impersonation','private_info','other'].includes(reason))return;
        await socialRequest('report',{reason,...(report.invite?{invite:report.invite}:report.mealId?{mealId:report.mealId}:{id:report.id}),...(text?{text}:{})});
        socialReport=null;
        show('Report sent','<p role="status">Report sent. Thanks — we review every report. '+escape(report.name)+" isn't notified.</p>"+
          (report.id&&socialData.connections.some(person=>person.id===report.id)?socialButton('block',report.id,'Also block '+report.name):'')+
          socialButton('home','','Back to friends & groups'));break;
      }
    }
  } catch(error) {
    if(error.message==='session_changed')return;
    if(form.dataset.form==='social-report')message("Couldn't send right now. Try again later.");
    else if(error.message==='stale') {await openFriendsGroups();message('Your group changed. We reloaded it; please review it again.');}
    else message(error.message==='selection_unavailable'?socialSelectionError:'This request could not be completed. Please try again.');
  } finally {if(trigger)trigger.disabled=false;}
}
async function socialAction(action, id, button) {
  const group=socialData.groups.find(item=>item.id===id);
  const person=[...socialData.connections,...socialData.blocks].find(item=>item.id===id);
  switch(action) {
    case 'social-home': return openFriendsGroups();
    case 'social-retry-people':
      if (button.disabled) return;
      button.disabled = true;
      try { return await mountSavedPeople(button.closest('[data-saved-people]'), true); }
      finally { button.disabled = false; }
    case 'social-invite-friend': return inviteFriend();
    case 'social-plan-with':
      if(credential && socialData.connections.some(p=>p.id===id))openPlan(null, 'undecided', false, id);
      break;
    case 'social-suggestion-confirm': case 'social-suggestion-dismiss': case 'social-suggestions-toggle': {
      if(button.disabled)return;
      const toggle=action==='social-suggestions-toggle';
      if(toggle&&!socialData.suggestionStatusLoaded)return;
      if(!toggle&&!socialData.suggestions.some(person=>person.id===id))return;
      const epoch=socialEpoch;
      button.disabled=true;
      try {
        const optedOut=!socialData.optedOut;
        await socialRequest(toggle?(optedOut?'suggestions-opt-out':'suggestions-opt-in'):action.slice(7),toggle?{}:{id});
        if(toggle) {
          socialData.optedOut=optedOut;
          socialData.suggestions=[];
          if(!optedOut)await loadSocialSuggestions();
        } else socialData.suggestions=socialData.suggestions.filter(person=>person.id!==id);
        socialData.loaded=false;
        if(epoch!==socialEpoch||!credential)return;
        if (button.closest?.('[data-saved-people]')) {
          const container = root.querySelector('[data-saved-people]');
          if (!container) return;
          await mountSavedPeople(container, true);
          if (!container.isConnected) return;
        } else show('Friends & groups',friendsGroupsMarkup());
        if(action==='social-suggestion-confirm')message("Confirmed. If they confirm too, they'll appear in My connections.");
      } catch(error) {
        if(error.message!=='session_changed')message('This request could not be completed. Please try again.');
      } finally {button.disabled=false;}
      break;
    }
    case 'social-retry-picker': {
      const container=button.closest('[data-social-picker]'), picker=socialPickers.get(container);
      return mountSocialPicker(container,pickerIds(container),picker?.groups ?? true,picker?.previous || []);
    }
    case 'social-clear-picker': {
      const container=button.closest('[data-social-picker]'), picker=socialPickers.get(container);
      if(picker){picker.selected.clear();picker.message='';paintSocialPicker(container);}break;
    }
    case 'social-pick-person': {
      const container=button.closest('[data-social-picker]');
      if(socialData.connections.some(p=>p.id===id))selectSocialPeople(container,[id],!pickerIds(container).includes(id));break;
    }
    case 'social-pick-group': {
      const container=button.closest('[data-social-picker]'), selected=pickerIds(container);
      if(group)selectSocialPeople(container,group.members.map(member=>member.id),!group.members.every(p=>selected.includes(p.id)));break;
    }
    case 'social-group-create': groupTitleForm();break;
    case 'social-group-rename': if(group)groupTitleForm(group);break;
    case 'social-group-members': groupMembersForm(group);break;
    case 'social-report':
      if(person)openSocialReport(person.name,{id});break;
    case 'social-report-invitation': case 'social-report-dinner': {
      const invitation=action==='social-report-invitation';
      const meal=invitation?invitationPreview:activeMeal;
      if(!dinnerReportButton(meal,invitation)||(invitation?invite:meal.id)!==id)return;
      // Names alone cannot identify an active connection. Omit the block offer
      // rather than guess which connection belongs to this host.
      openSocialReport(socialName(meal.hostName).trim().split(/\s+/)[0],invitation?{invite:id}:{mealId:id},true);break;
    }
    case 'social-connection-remove': case 'social-block': case 'social-stop-inclusion': case 'social-group-delete':
    case 'social-unblock': case 'social-allow-inclusion': {
      if(!person&&!group)return;
      const operation=action.slice(7), label=button.textContent;
      const fromPeople = Boolean(button.closest?.('[data-saved-people]'));
      socialConfirmation={action:operation,payload:{id},fromPeople};
      show(label,'<p>'+escape(group?.title||person?.name)+'</p><p>'+(group?'Deleting a group never deletes connections or dates.':operation==='unblock'?'Unblocking does not restore the connection. They won’t be notified.':'They won’t be notified. No reason is shared.')+'</p>'+socialButton('confirm','',label)+(fromPeople?'<button type="button" data-action="close">Cancel</button>':socialButton('home','','Cancel')));break;
    }
    case 'social-confirm': {
      const pending=socialConfirmation;
      if(!pending||button.disabled)return;
      button.disabled=true;
      try {
        await socialRequest(pending.action,pending.payload);
        socialConfirmation=null;
        if(pending.fromPeople) {
          if(button.isConnected && panel.open)panel.close();
          await mountSavedPeople(root.querySelector('[data-saved-people]'), true);
        }
        else {await openFriendsGroups();loadSocialInvitations();}
      }
      catch {message('This request could not be completed. Please try again.');}
      finally {button.disabled=false;}
      break;
    }
    case 'social-decline-invite': {
      const item = socialData.invitations.find(invitation => invitation.invite === id);
      if (!credential || !item || decliningInvitations.has(id)) return;
      show('Decline invitation to '+planDisplayTitle(item)+'?', '<p>The host will see you as declined.</p><div class="row">'+
        socialButton('confirm-decline', id, 'Decline')+'<button type="button" data-action="close">Cancel</button></div>');
      break;
    }
    case 'social-confirm-decline': return declineInvitation(id, button);
    case 'social-open-invite': return openInvitation(id);
    case 'social-join': return joinInvitation(button);
    case 'social-dismiss-receipt': connectionReceipt=null;mealDetails(activeMeal);break;
    case 'social-edit-targets': editDinnerTargets();break;
    case 'social-retry-targets': if(activeMeal?.organizer)loadDinnerTargets(activeMeal);break;
  }
}

async function declineInvitation(id, button) {
  const pending = decliningInvitations;
  if (!credential || !panel.open || !button.isConnected || button.disabled || pending.has(id) ||
      !socialData.invitations.some(item => item.invite === id)) return;
  pending.add(id);
  button.disabled = true;
  try {
    const result = await socialRequest('invitation-decline', {invite:id});
    if (result?.ok !== true) throw Error('decline_unavailable');
  } catch (error) {
    if (error.message !== 'session_changed' && (button.isConnected && panel.open || !panel.open && savedPeopleView)) {
      message("Couldn't decline right now. Please try again.");
    }
    return;
  } finally {
    pending.delete(id);
    button.disabled = false;
  }
  invitationRevision++;
  socialData.invitations = socialData.invitations.filter(item => item.invite !== id);
  const confirmedHere = panel.open && button.isConnected;
  if (confirmedHere) panel.close();
  const visit = savedPeopleView;
  const slot = visit?.container.querySelector('[data-people-invitations]');
  const cards = savedInvitationCards();
  if (slot) {
    slot.innerHTML = cards;
    if (confirmedHere) {
      const next = slot.querySelector('button') || visit.container.querySelector('[data-action="social-invite-friend"]');
      next?.focus({preventScroll:true});
    }
  }
  if (!visit && !panel.open) render();
  if (confirmedHere || !panel.open && visit) message('Invitation declined.');
  // Refresh just the invitations. Keep the confirmed removal and the other
  // visible cards if the read fails, and preserve open connection details.
  if (await loadSocialInvitations(() => !savedPeopleView, undefined, id) && visit === savedPeopleView && slot?.isConnected) {
    const refreshed = savedInvitationCards();
    if (cards !== refreshed) slot.innerHTML = refreshed;
  }
}
