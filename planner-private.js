'use strict';

// Dinner forms explicitly copy only dinner fields, never list names or notes.
const privatePlacesKey = 'enkai-private-places-v1';
const planningPreferencesKey = 'enkai-planning-preferences-v1';
let privatePlaces;
let deviceSheet = null;
let placeListsEpoch = 0;
let accountPlaces = emptyAccountPlaces();
let eveningPicks = [];
let sortSavedPlacesByName = false;
const placeSyncCopy = "Couldn't sync. Changes need a connection.";
function emptyAccountPlaces() {
  return { session: '', account: '', loaded: false, offline: false, busy: false, handled: false,
    data: { version: 1, lastList: '', lists: [] } };
}
function clearAccountPlaceLists() {
  placeListsEpoch++;
  accountPlaces = emptyAccountPlaces();
  eveningPicks = [];
  sortSavedPlacesByName = false;
  privatePlaces = undefined;
  deviceSheet = null;
  state.wishes = [];
}
function accountListsCurrent() { return Boolean(credential && accountPlaces.session === credential); }
function listsReadOnly() { return Boolean(credential && (!accountListsCurrent() || !accountPlaces.loaded || accountPlaces.offline || accountPlaces.busy)); }
function placeStorageCopy() { return credential ? 'Saved to your account. Only you can see your lists.' : 'Saved on this device'; }
function placeWriteDisabled() { return listsReadOnly() ? ' disabled' : ''; }
function placeSyncMarkup() {
  return '<div data-place-sync>' + placeSyncContent() + '</div>';
}
function placeSyncContent() {
  return credential && (!accountListsCurrent() || !accountPlaces.loaded || accountPlaces.offline) ?
    '<p role="status">' + (accountPlaces.offline ? placeSyncCopy : 'Loading your lists…') + '</p><button type="button" data-action="private-retry">Retry sync</button>' : '';
}
function acceptAccountPlaces(result) {
  if (!result || typeof result.account !== 'string' || !Array.isArray(result.lists)) throw Error('Could not load your lists.');
  const lastList = accountPlaces.data.lastList;
  accountPlaces.account = result.account;
  accountPlaces.data = { version: 1, lastList: result.lists.some(l => l.id === lastList) ? lastList : result.lists[0]?.id || '', lists: result.lists };
  accountPlaces.loaded = true; accountPlaces.offline = false;
}
async function listRequest(action, payload = {}) {
  const session = credential, epoch = placeListsEpoch;
  if (!session || !accountListsCurrent()) throw Error('session_changed');
  let result;
  try {
    result = await api(action, payload);
    if (result?.error) throw Error(result.error);
  } catch (error) {
    if (session !== credential || epoch !== placeListsEpoch) throw Error('session_changed');
    throw error;
  }
  if (session !== credential || epoch !== placeListsEpoch) throw Error('session_changed');
  return result;
}
async function loadAccountPlaceLists({background = false} = {}) {
  if (!credential) return false;
  if (!accountListsCurrent()) {
    clearAccountPlaceLists(); accountPlaces.session = credential;
  }
  if (accountPlaces.busy) return false;
  const epoch = placeListsEpoch;
  accountPlaces.busy = true;
  refreshPrivateSaveControls();
  try { acceptAccountPlaces(await listRequest('lists-get')); }
  catch (error) { if (epoch === placeListsEpoch && error.message !== 'session_changed') accountPlaces.offline = true; return false; }
  finally {
    if (epoch === placeListsEpoch) {
      accountPlaces.busy = false;
      if (background) paintLoadedPlaceLists();
      else render();
      refreshPrivateSaveControls();
    }
  }
  void syncGuideSaves();
  return true;
}
function paintLoadedPlaceLists() {
  if (restoringSignIn) return;
  const places = root.querySelector('.saved-places');
  if (places) places.outerHTML = privateListsMarkup();
  const picker = panel.open && panel.querySelector('[data-from-your-lists]');
  if (picker) picker.outerHTML = fromYourListsMarkup(picker.open);
  const offer = privateImportMarkup();
  if (offer && !root.querySelector('[data-place-import]')) root.insertAdjacentHTML('beforeend', offer);
}
async function accountListWrite(action, payload) {
  if (listsReadOnly()) throw Error(placeSyncCopy);
  const epoch = placeListsEpoch;
  let ownsBusy = true;
  accountPlaces.busy = true;
  refreshPrivateSaveControls();
  try {
    const result = await listRequest(action, payload);
    acceptAccountPlaces(result);
    return result;
  } catch (error) {
    if (error.message === 'session_changed') throw error;
    if (error.message === 'stale') {
      // Keep the form open; its captured version must never become a fresh write.
      // The reload releases its own lock and may start a background guide save.
      ownsBusy = false;
      accountPlaces.busy = false;
      await loadAccountPlaceLists();
      if (epoch !== placeListsEpoch) throw Error('session_changed');
      throw Error('This list changed on another device');
    }
    if (!error.status || error.status >= 500) accountPlaces.offline = true;
    const copy = {list_limit:'You can have up to 20 lists, with 200 places in each list.', place_limit:'You can save up to 200 places in a list.',
      import_limit:'Could not move these lists. Use names up to 60 characters and notes up to 200 characters, including merged notes.',
      unavailable:'This list is unavailable.'};
    throw Error(copy[error.message] || (accountPlaces.offline ? placeSyncCopy : error.message));
  } finally { if (ownsBusy && epoch === placeListsEpoch) { accountPlaces.busy = false; if (typeof view !== 'undefined' && view === 'wishlist') render(); refreshPrivateSaveControls(); } }
}
function deviceImportData() {
  const data = devicePlaceLists();
  return { data, count: data.lists.reduce((n, l) => n + l.places.length, 0) };
}
function privateImportMarkup() {
  if (!accountListsCurrent() || !accountPlaces.loaded || accountPlaces.handled) return '';
  const { count } = deviceImportData();
  if (!count) return '';
  return '<section class="card stack" data-place-import><p>Move ' + count + ' places from this device to your account?</p>' +
    '<div class="row"><button type="button" data-action="private-import"' + placeWriteDisabled() + '>Move</button>' +
    '<button type="button" data-action="private-import-later">Not now</button></div></section>';
}
async function moveDevicePlaces() {
  const { data } = deviceImportData();
  // Keep the exact chunks and their receipts across partial/lost responses.
  if (!data.importChunks) {
    const chunks = [];
    let chunk = {importId:data.importId || crypto.randomUUID(),lists:[]};
    const size = lists => new TextEncoder().encode(JSON.stringify({action:'lists-import',...chunk,lists,versions:[]})).byteLength;
    for (const list of data.lists) {
      let part = {name:list.name,places:[]};
      if (chunk.lists.length === 20) { chunks.push(chunk); chunk = {importId:crypto.randomUUID(),lists:[]}; }
      chunk.lists.push(part);
      for (const p of list.places) {
        const place = {name:p.name,location:p.location || '',note:p.note || '',...(p.placeId?{placeId:p.placeId}:{})};
        part.places.push(place);
        // Reserve room for up to 20 current UUID/version pairs in the envelope.
        if (part.places.length > 200 || size(chunk.lists) >= 396000) {
          part.places.pop();
          if (!part.places.length) chunk.lists.pop();
          if (!chunk.lists.length) throw Error(placeSyncCopy);
          chunks.push(chunk);
          part = {name:list.name,places:[place]};
          chunk = {importId:crypto.randomUUID(),lists:[part]};
          if (size(chunk.lists) >= 396000) throw Error(placeSyncCopy);
        }
      }
    }
    if (chunk.lists.length) chunks.push(chunk);
    data.importChunks = chunks;
    data.importId = chunks[0]?.importId;
    writeDevice(privatePlacesKey, data);
  }
  let moved = 0;
  for (const chunk of data.importChunks) {
    // Include only lists touched by this chunk, including lists created by an
    // earlier chunk. Linked accounts can legitimately have more than 20 lists.
    const versions = [];
    for (const part of chunk.lists) {
      const list = placeLists().lists.find(l => l.name.toLowerCase() === part.name.trim().toLowerCase());
      if (list && !versions.some(v => v.id === list.id)) versions.push({id:list.id,version:list.version});
    }
    const payload = {...chunk,versions};
    if (new TextEncoder().encode(JSON.stringify({action:'lists-import',...payload})).byteLength >= 400000) throw Error(placeSyncCopy);
    const result = await accountListWrite('lists-import', payload);
    moved += result.moved;
  }
  // Leave an empty migration marker to prevent the legacy wishes/guide hearts
  // from resurrecting the cleared device copy on the next signed-out visit.
  const empty = { version: 1, lastList: 'places-to-try', guideSeen: data.guideSeen || {},
    lists: [{id:'places-to-try',name:'Places to try',places:[]}] };
  writeDevice(privatePlacesKey, empty); privatePlaces = empty;
  const old = readDevice('nocturne-planner-preview-v1', {});
  if (Array.isArray(old.wishes)) writeDevice('nocturne-planner-preview-v1', {...old,wishes:[]});
  accountPlaces.handled = true;
  for (const prompt of panel.querySelectorAll('[data-place-import]')) prompt.remove();
  render(); message('Moved ' + moved + ' places to your account.');
}
function readDevice(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; }
}
function writeDevice(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch { throw Error('This browser could not save your changes.'); }
}
function placeLists() {
  if (credential) return accountListsCurrent() ? accountPlaces.data : {version:1,lastList:'',lists:[]};
  return devicePlaceLists();
}
function devicePlaceLists() {
  if (privatePlaces) return privatePlaces;
  const saved = readDevice(privatePlacesKey, null);
  if (saved?.version === 1 && Array.isArray(saved.lists) && saved.lists.length) return privatePlaces = saved;
  const old = readDevice('nocturne-planner-preview-v1', {});
  privatePlaces = { version: 1, lastList: 'places-to-try', guideSeen: {}, lists: [
    { id: 'places-to-try', name: 'Places to try', places: Array.isArray(old.wishes) ? old.wishes : [] },
  ] };
  // Commit the version marker together with the migrated places; retain the old key.
  try { writeDevice(privatePlacesKey, privatePlaces); } catch { /* Read-only storage must not prevent opening a dinner. Retry migration next visit. */ }
  return privatePlaces;
}
function persistPlaceLists() {
  if (credential) throw Error('Account lists must be synced.');
  const data = placeLists();
  // A receipt covers the exact device copy approved by Move. Later signed-out
  // edits need a new receipt, even if an earlier response was lost.
  delete data.importId;
  delete data.importChunks;
  writeDevice(privatePlacesKey, data);
}
function lastPlaceList() { const data = placeLists(); return data.lists.find(l => l.id === data.lastList) || data.lists[0] || {id:'',name:'Places to try',places:[]}; }
function createPlaceList(name) {
  name = String(name).trim().slice(0, 60);
  if (!name) throw Error('Enter a list name.');
  if (credential) return accountListWrite('list-create', {name}).then(result => placeLists().lists.find(l => l.id === result.id));
  const list = { id: crypto.randomUUID(), name, places: [] };
  placeLists().lists.push(list); placeLists().lastList = list.id; persistPlaceLists(); return list;
}
function renamePlaceList(id, name) {
  name = String(name).trim().slice(0, 60);
  if (!name) throw Error('Enter a list name.');
  const list = placeLists().lists.find(l => l.id === id);
  if (credential) return accountListWrite('list-rename', {id,version:list?.version,name});
  if (list) { list.name = name; persistPlaceLists(); }
}
function deletePlaceList(id) {
  if (credential) return accountListWrite('list-delete', {id,version:placeLists().lists.find(l => l.id === id)?.version});
  const data = placeLists();
  data.lists = data.lists.filter(l => l.id !== id);
  if (!data.lists.length) data.lists.push({ id: 'places-to-try', name: 'Places to try', places: [] });
  if (!data.lists.some(l => l.id === data.lastList)) data.lastList = data.lists[0].id;
  persistPlaceLists();
}
function sameSavedPlace(a, b) {
  if (a.placeId && b.placeId) return a.placeId === b.placeId;
  if (a.name.toLocaleLowerCase() !== b.name.toLocaleLowerCase()) return false;
  // Account list-save matches locations case-insensitively.
  return a.location === b.location || Boolean(credential &&
    (a.location || '').toLocaleLowerCase() === (b.location || '').toLocaleLowerCase());
}
function findSavedPlace(place) {
  for (const list of placeLists().lists) {
    const saved = list.places.find(p => sameSavedPlace(p, place));
    if (saved) return { list, place: saved };
  }
  return null;
}
function savePrivatePlace(place, listId = lastPlaceList().id, note = '') {
  if (credential) return saveAccountPlace(place, listId, note);
  const list = placeLists().lists.find(l => l.id === listId) || lastPlaceList();
  const existing = list.places.find(p => sameSavedPlace(p, place));
  if (existing) existing.note = String(note).slice(0, 500);
  else list.places.push({ id: crypto.randomUUID(), name: String(place.name).slice(0, 120),
    location: String(place.location || '').slice(0, 120), ...(place.placeId ? { placeId: place.placeId } : {}),
    note: String(note).slice(0, 500), interested: [] });
  placeLists().lastList = list.id; persistPlaceLists();
  return existing || list.places.at(-1);
}
function removePrivatePlace(listId, id) {
  const list = placeLists().lists.find(l => l.id === listId);
  if (credential) return accountListWrite('list-remove', {id:listId,version:list?.version,itemId:id});
  if (list) { list.places = list.places.filter(p => p.id !== id); persistPlaceLists(); }
}
async function saveAccountPlace(place, listId, note = '', extra = {}) {
  let list = placeLists().lists.find(l => l.id === listId) || lastPlaceList();
  if (!list.id) list = await createPlaceList('Places to try');
  const result = await accountListWrite('list-save', {id:list.id,version:list.version,
    place:{name:place.name,location:place.location || '',note,...(place.placeId?{placeId:place.placeId}:{})},...extra});
  placeLists().lastList = result.id;
  return placeLists().lists.find(l => l.id === result.id)?.places.find(p => sameSavedPlace(p, place));
}
function privateSaveControl(place) {
  const saved = Boolean(findSavedPlace(place));
  return '<span class="private-save"><button type="button" data-action="private-save" data-place="' + escape(JSON.stringify(place)) +
    '" aria-pressed="' + saved + '"' + placeWriteDisabled() + '>' + (saved ? 'Saved · Edit or remove' : 'Save place') + '</button><span data-save-followup></span></span>';
}
function refreshPrivateSaveControls() {
  for (const scope of [root, panel]) {
    for (const status of scope.querySelectorAll('[data-place-sync]')) status.innerHTML = placeSyncContent();
    for (const control of scope.querySelectorAll('[data-action=wish-new], [data-action=private-list-new], [data-action=private-list-rename], [data-action=private-list-delete], [data-action=private-import], [data-form=private-place] [name], [data-form=private-place] .primary, [data-action=private-remove], [data-form=private-add] [name], [data-form=private-add] .primary, [data-form=private-list] [name], [data-form=private-list] .primary')) control.disabled = listsReadOnly();
    for (const button of scope.querySelectorAll('[data-action=private-save]')) {
      const saved = Boolean(findSavedPlace(JSON.parse(button.dataset.place)));
      button.textContent = saved ? 'Saved · Edit or remove' : 'Save place'; button.setAttribute('aria-pressed', String(saved));
      button.disabled = listsReadOnly();
      button.parentElement.querySelector('[data-save-followup]').replaceChildren();
    }
  }
}
function openDeviceSheet(title, body, context = {}) {
  deviceSheet = { nodes: [...panel.childNodes], open: panel.open, scrollTop: panel.scrollTop, focus: panel.querySelector(':focus'), ...context };
  show(title, body, true);
}
function closeDeviceSheet() {
  const previous = deviceSheet; if (!previous) return;
  deviceSheet = null;
  panel.replaceChildren(...previous.nodes); panel.scrollTop = previous.scrollTop;
  if (!previous.open) { panel.close(); render(); }
  refreshPrivateSaveControls(); syncPinnedActionLayout();
  previous.focus?.focus({preventScroll:true});
  if (previous.open && panel.querySelector('.dinner-detail') && activeMeal) startDinnerRefresh(activeMeal);
  return previous;
}
function listSelect(selected) {
  return '<label>List<select name="list"' + placeWriteDisabled() + '>' + (placeLists().lists.length ? placeLists().lists : [lastPlaceList()]).map(l => '<option value="' + escape(l.id) + '" ' +
    (l.id === selected ? 'selected' : '') + '>' + escape(l.name) + '</option>').join('') + '</select></label>';
}
function editPrivatePlace(listId, id) {
  const list = placeLists().lists.find(l => l.id === listId), place = list?.places.find(p => p.id === id);
  if (!place) return;
  openDeviceSheet('Saved place', '<form class="stack" data-form="private-place"><h3>' + escape(place.name) + '</h3><p>' + placeStorageCopy() + '</p>' + placeSyncMarkup() +
    listSelect(listId) + '<label>Note<textarea name="note" maxlength="' + (credential ? 200 : 500) + '"' + placeWriteDisabled() + '>' + escape(place.note) + '</textarea></label>' +
    (place.interested?.length ? '<p>Previous companion notes: ' + escape(place.interested.join(', ')) + '</p>' : '') +
    '<button class="primary"' + placeWriteDisabled() + '>Save changes</button><button type="button" data-action="private-remove"' + placeWriteDisabled() + '>Remove from list</button>' +
    '<button type="button" data-action="private-cancel">Cancel</button></form>', { listId, place, version:list.version,
      versions:placeLists().lists.map(l => ({id:l.id,version:l.version})) });
}
function savedPlaceForPick({listId, id}) {
  return placeLists().lists.find(list => list.id === listId)?.places.find(place => place.id === id);
}
function eveningPickStatus() {
  return eveningPicks.length ? eveningPicks.length + ' of 5 selected' : 'Select up to 5 restaurants from your lists.';
}
function toggleEveningPlace(id, button) {
  const listId = button.dataset.list;
  const index = eveningPicks.findIndex(pick => pick.listId === listId && pick.id === id);
  if (index >= 0) eveningPicks.splice(index, 1);
  else {
    const place = savedPlaceForPick({listId, id});
    if (!place) return;
    if (eveningPicks.length >= 5) { message('You can choose up to five restaurants.'); return; }
    // Restaurant ballots identify choices by name, including places saved in several lists.
    if (eveningPicks.some(pick => savedPlaceForPick(pick)?.name.trim().toLocaleLowerCase() === place.name.trim().toLocaleLowerCase())) {
      message('A restaurant with this name is already selected.'); return;
    }
    eveningPicks.push({listId, id});
  }
  button.setAttribute('aria-pressed', String(index < 0));
  root.querySelector('[data-evening-status]').textContent = eveningPickStatus();
  root.querySelector('[data-action=private-plan-evening]').disabled = !eveningPicks.length;
}
function planSavedEvening() {
  const places = eveningPicks.map(savedPlaceForPick).filter(Boolean).map(({name, location, placeId}) => ({name, location, placeId}));
  if (!places.length) return;
  if (!credential) { chooseSignIn(); return; }
  if (places.length === 1) mealForm(places[0]);
  else mealForm({places, location: places.find(place => place.location)?.location}, 'date');
}
function savedPlaceRow(list, place) {
  const attributes = ' data-list="' + escape(list.id) + '" data-id="' + escape(place.id) + '"';
  const picked = eveningPicks.some(pick => pick.listId === list.id && pick.id === place.id);
  return '<article class="saved-place-row"><button type="button" class="saved-place-pick" data-action="private-pick-place"' + attributes +
    ' aria-pressed="' + picked + '"><span class="saved-place-check" aria-hidden="true">✓</span><span><strong>' + escape(place.name) + '</strong>' +
    (place.location ? '<small>' + escape(place.location) + '</small>' : '') + '</span></button>' +
    '<button type="button" class="saved-place-edit" data-action="private-edit"' + attributes + ' aria-label="Edit or remove ' + escape(place.name) + '">Edit</button>' +
    (place.note ? '<p class="saved-place-note">' + escape(place.note) + '</p>' : '') + '</article>';
}
function privateListsMarkup() {
  const lists = placeLists().lists, hasPlaces = lists.some(list => list.places.length);
  eveningPicks = eveningPicks.filter(savedPlaceForPick);
  const empty = !hasPlaces && (!credential || accountPlaces.loaded) ?
    '<section class="card stack saved-places-empty"><h3>Where would you like to go?</h3><p>Add a restaurant you’d like to visit. You can also save restaurants from the restaurant shortlist in Discover.</p><button class="primary" type="button" data-view="discover">Explore restaurants</button></section>' : '';
  return '<div class="saved-places stack"><div class="saved-places-heading"><h2>Your place lists</h2><p class="muted">' +
    (credential ? placeStorageCopy() : 'Saved on this device. Only you can see these lists and notes.') + '</p><div class="row"><button data-action="wish-new"' + placeWriteDisabled() + '>Add a restaurant</button>' +
    '<button data-action="private-list-new"' + placeWriteDisabled() + '>New list</button></div></div>' + placeSyncMarkup() + empty +
    (hasPlaces ? '<div class="saved-plan-tools"><div class="row spread"><button class="primary" type="button" data-action="private-plan-evening"' + (eveningPicks.length ? '' : ' disabled') + '>Plan an evening out</button>' +
      '<button type="button" data-action="private-sort-places" aria-pressed="' + sortSavedPlacesByName + '">Sort A–Z</button></div><small data-evening-status role="status">' + eveningPickStatus() + '</small></div>' : '') +
    lists.map(list => {
      const places = sortSavedPlacesByName ? [...list.places].sort((a,b) => a.name.localeCompare(b.name)) : list.places;
      return '<section class="card saved-place-list"><div class="row spread"><h3>' + escape(list.name) + '</h3><details><summary>Manage list</summary><div class="row">' +
        '<button data-action="private-list-rename" data-id="' + escape(list.id) + '"' + placeWriteDisabled() + '>Rename list</button><button data-action="private-list-delete" data-id="' + escape(list.id) + '"' + placeWriteDisabled() + '>Delete list</button></div></details></div>' +
        places.map(place => savedPlaceRow(list, place)).join('') + (hasPlaces && !places.length ? '<small>No places in this list yet.</small>' : '') + '</section>';
    }).join('') + '</div>';
}
function fromYourListsMarkup(open = false) {
  if (!credential) syncGuideSaves();
  return '<details data-from-your-lists' + (open ? ' open' : '') + '><summary>From your lists</summary><p>' + placeStorageCopy() + '</p>' + placeSyncMarkup() + privateImportMarkup() + placeLists().lists.map(list => '<div class="stack"><h4>' + escape(list.name) + '</h4>' +
    list.places.map(p => '<button type="button" data-action="private-use-place" data-list="' + escape(list.id) + '" data-id="' + escape(p.id) + '">' + escape(p.name) + '</button>').join('') + '</div>').join('') + '</details>';
}
function planningPreferences() {
  const p = readDevice(planningPreferencesKey, {});
  return { duration: durations.includes(p.duration) ? p.duration : 90,
    areas: Array.isArray(p.areas) ? p.areas.filter(a => typeof a === 'string').slice(0, 5) : [],
    ...(typeof p.timePreferences==='string'&&p.timePreferences?{timePreferences:p.timePreferences.slice(0,200)}:{}),
    group: typeof p.group === 'string' ? p.group : '' };
}
function setPlanningPreferences(duration, areas, group, timePreferences = '') {
  if (!durations.includes(Number(duration))) throw Error('Choose a duration.');
  areas = String(areas).split('\n').map(a => a.trim()).filter(Boolean);
  if (areas.length > 5 || areas.some(a => a.length > 120)) throw Error('Enter up to five areas, each up to 120 characters.');
  const validGroup = socialData.groups.some(g => g.id === group) || (!socialData.loaded && group === planningPreferences().group);
  writeDevice(planningPreferencesKey, { duration: Number(duration), areas, group: validGroup ? group : '', ...(timePreferences?{timePreferences:String(timePreferences).slice(0,200)}:{}) });
}
function clearPlanningPreferences() { localStorage.removeItem(planningPreferencesKey); }
function recentConnectionUsage() { return readDevice('enkai-recent-connections-v1', {}); }
function recordRecentConnections(ids) {
  const recent = recentConnectionUsage();
  for (const id of ids) recent[id] = Date.now();
  try { writeDevice('enkai-recent-connections-v1', recent); } catch { /* Optional shortcut. */ }
}
async function openPlanningPreferences() {
  const session = credential;
  const groupsReady = await loadSocialChoices();
  if (session !== credential) return;
  const p = planningPreferences();
  openDeviceSheet('Planning preferences', '<form class="stack" data-form="private-preferences" data-groups-ready="' + groupsReady + '"><p>Saved on this device. Used only to prefill your own plans.</p>' +
    '<label>Usual duration<select name="duration">' + durations.map(m => '<option value="' + m + '" ' + (p.duration === m ? 'selected' : '') + '>' + durationLabel(m) + '</option>').join('') + '</select></label>' +
    '<label>Default time preferences<input name="timePreferences" maxlength="200" value="' + escape(p.timePreferences) + '"></label>' +
    '<label>Preferred areas, one per line (up to 5)<textarea name="areas" maxlength="604" rows="5">' + escape(p.areas.join('\n')) + '</textarea></label>' +
    '<label>Default group<select name="group" ' + (groupsReady ? '' : 'disabled') + '><option value="">No default group</option>' + socialData.groups.map(g => '<option value="' + escape(g.id) + '" ' + (p.group === g.id ? 'selected' : '') + '>' + escape(g.title) + '</option>').join('') + '</select></label>' +
    (groupsReady ? '' : '<small>Groups could not be loaded. Your existing default group will be kept. Reopen preferences to try again.</small>') +
    '<button class="primary">Save preferences</button><button type="button" data-action="private-preferences-clear">Clear preferences</button><button type="button" data-action="private-cancel">Cancel</button></form>');
}
function privateAction(action, id, button) {
  if (credential && ['private-save','private-remove','private-list-delete','private-import','private-import-later','private-retry'].includes(action)) return accountPrivateAction(action, id, button);
  switch (action) {
    case 'private-pick-place': toggleEveningPlace(id, button); break;
    case 'private-plan-evening': planSavedEvening(); break;
    case 'private-sort-places':
      sortSavedPlacesByName = !sortSavedPlacesByName;
      render();
      root.querySelector('[data-action=private-sort-places]')?.focus();
      break;
    case 'private-time-chip': {
      const form = panel.querySelector('.wizard') || panel.querySelector('[data-form=manage]');
      const settings = wizardTimeSettings.get(form) || { start: '19:00', count: 4, skip: '' };
      const start = form.querySelector('[name=time]')?.value.slice(11, 16) || settings.start;
      fillWizardTimes(form, id, { ...settings, start }); break;
    }
    case 'private-adjust': openTimeAdjust(panel.querySelector('.wizard')); break;
    case 'private-duration': {
      const form = panel.querySelector('.wizard') || panel.querySelector('[data-form=manage]'); form.querySelector('[name=duration]').value = id;
      syncDurationChips(form);
      persistOpenDraft(); break;
    }
    case 'private-cancel': closeDeviceSheet(); break;
    case 'private-preferences': openPlanningPreferences(); break;
    case 'private-preferences-clear': clearPlanningPreferences(); closeDeviceSheet(); break;
    case 'private-save': {
      const place = JSON.parse(button.dataset.place), saved = findSavedPlace(place);
      if (saved) editPrivatePlace(saved.list.id, saved.place.id);
      else {
        savePrivatePlace(place); refreshPrivateSaveControls();
        button.parentElement.querySelector('[data-save-followup]').innerHTML = '<small>Saved on this device</small><button type="button" data-action="private-edit" data-list="' + escape(lastPlaceList().id) + '" data-id="' + escape(findSavedPlace(place).place.id) + '">Change list / Add note</button>';
      }
      break;
    }
    case 'private-edit': editPrivatePlace(button.dataset.list, id); break;
    case 'private-remove': removePrivatePlace(deviceSheet.listId, deviceSheet.place.id); closeDeviceSheet(); break;
    case 'private-list-new': case 'private-list-rename': {
      const list = placeLists().lists.find(l => l.id === id);
      openDeviceSheet(list ? 'Rename list' : 'New list', '<form class="stack" data-form="private-list" data-id="' + escape(list?.id || '') + '" data-version="' + (list?.version || '') + '"><label>List name<input name="name" maxlength="60" required value="' + escape(list?.name) + '"></label><button class="primary"' + placeWriteDisabled() + '>Save list</button><button type="button" data-action="private-cancel">Cancel</button></form>'); break;
    }
    case 'private-list-delete':
      if (window.confirm('Delete this list and its saved places on this device?')) { deletePlaceList(id); render(); } break;
    case 'private-use-place': {
      const place = placeLists().lists.find(l => l.id === button.dataset.list)?.places.find(p => p.id === id);
      const input = panel.querySelector('[name=restaurants]'); if (!place || !input) return;
      const names = input.value.split('\n').filter(Boolean), limit = input.form.dataset.flow === 'restaurant' ? 1 : 5;
      if (names.includes(place.name)) return;
      if (names.length >= limit) { message(limit === 1 ? 'One restaurant is already selected.' : 'You can add up to five restaurants.'); return; }
      input.value = [...names, place.name].join('\n');
      const venues = input.form.querySelector('[name=venues]');
      if (place.placeId && venues) venues.value = JSON.stringify([...JSON.parse(venues.value || '[]').filter(v => v.name !== place.name), { name: place.name, placeId: place.placeId }]);
      const destination = input.form.querySelector('[name=location]');
      if (place.location && destination && (input.form.dataset.flow === 'restaurant' || !destination.value)) {
        destination.value = place.location; autofillTimeZone(input.form);
      }
      updateSelectedRestaurants(); persistOpenDraft(); break;
    }
  }
}
function submitPrivateForm(form) {
  if (credential && ['private-list','private-place','private-add'].includes(form.dataset.form)) return submitAccountPrivateForm(form);
  const data = new FormData(form), value = key => String(data.get(key) || '').trim();
  switch (form.dataset.form) {
    case 'private-list': if (form.dataset.id) renamePlaceList(form.dataset.id, value('name')); else createPlaceList(value('name')); break;
    case 'private-place': {
      const { listId, place } = deviceSheet;
      if (listId === value('list')) { place.note = value('note').slice(0, 500); placeLists().lastList = listId; persistPlaceLists(); }
      else { const saved = savePrivatePlace(place, value('list'), value('note')); saved.interested = place.interested || []; removePrivatePlace(listId, place.id); }
      break;
    }
    case 'private-add': savePrivatePlace({ name: value('name'), location: value('location') }, value('list'), value('note')); break;
    case 'private-preferences': setPlanningPreferences(value('duration'), value('areas'), form.dataset.groupsReady === 'false' ? planningPreferences().group : value('group'), value('timePreferences')); break;
    case 'private-adjust': return applyTimeAdjust(form);
  }
  closeDeviceSheet();
}

async function accountPrivateAction(action, id, button) {
  switch (action) {
    case 'private-retry': await loadAccountPlaceLists(); return;
    case 'private-import-later':
      accountPlaces.handled = true;
      for (const prompt of panel.querySelectorAll('[data-place-import]')) prompt.remove();
      render(); return;
    case 'private-import': await moveDevicePlaces(); return;
    case 'private-list-delete':
      if (window.confirm('Delete this list and its saved places from your account?')) await deletePlaceList(id);
      return;
    case 'private-remove': {
      const sheet = deviceSheet;
      await accountListWrite('list-remove', {id:sheet.listId,version:sheet.version,itemId:sheet.place.id});
      if (sheet === deviceSheet) closeDeviceSheet(); return;
    }
    case 'private-save': {
      const place = JSON.parse(button.dataset.place), saved = findSavedPlace(place);
      if (saved) { editPrivatePlace(saved.list.id, saved.place.id); return; }
      await savePrivatePlace(place);
      refreshPrivateSaveControls();
      button.parentElement.querySelector('[data-save-followup]').innerHTML = '<small>' + placeStorageCopy() + '</small><button type="button" data-action="private-edit" data-list="' + escape(lastPlaceList().id) + '" data-id="' + escape(findSavedPlace(place).place.id) + '">Change list / Add note</button>';
    }
  }
}
async function submitAccountPrivateForm(form) {
  if (form.dataset.saving) return;
  const sheet = deviceSheet, data = new FormData(form), value = key => String(data.get(key) || '').trim();
  const session = credential;
  form.dataset.saving = 'true';
  try {
    if (form.dataset.form === 'private-list') {
      if (form.dataset.id) await accountListWrite('list-rename', {id:form.dataset.id,version:Number(form.dataset.version),name:value('name')});
      else await createPlaceList(value('name'));
    } else if (form.dataset.form === 'private-add') {
      const id = value('list');
      const version = sheet.versions.find(l => l.id === id)?.version;
      await saveAccountPlace({name:value('name'),location:value('location')}, id, value('note'), id ? {version} : {});
    } else {
      const { listId, place, version, versions } = sheet, dest = value('list');
      if (listId === dest) await saveAccountPlace(place, dest, value('note'), {version,itemId:place.id});
      else await saveAccountPlace(place, dest, value('note'), {version:versions.find(l => l.id === dest)?.version,
        sourceId:listId,sourceVersion:version,sourceItemId:place.id});
    }
    if (session === credential && sheet === deviceSheet) closeDeviceSheet();
  } finally { delete form.dataset.saving; }
}

const wizardTimeSettings = new WeakMap();
function wizardFilterMarkup() {
  return '<div class="row filter-chips" aria-label="Candidate time shortcuts">' +
    '<button type="button" data-action="private-time-chip" data-id="weeknights" aria-pressed="false">Weeknights</button>' +
    '<button type="button" data-action="private-time-chip" data-id="weekends" aria-pressed="false">Weekends</button>' +
    '<button type="button" data-action="private-adjust">Adjust</button></div><small>Fill options to review and edit before saving.</small>' +
    '<div class="row filter-chips" aria-label="Duration">' + durations.map(m => '<button type="button" data-action="private-duration" data-id="' + m + '" aria-pressed="' + (planningPreferences().duration === m) + '">' + durationLabel(m) + '</button>').join('') + '</div>';
}
function syncDurationChips(form) {
  const duration = form.querySelector('[name=duration]')?.value;
  for (const chip of form.querySelectorAll('[data-action=private-duration]')) chip.setAttribute('aria-pressed', String(chip.dataset.id === duration));
}
function nextEvenings(mode, zone, settings = {}, now = Date.now()) {
  if (!EnkaiTime.validZone(zone)) throw Error('Choose the destination time zone first.');
  const start = settings.start || '19:00', count = Number(settings.count || 4), skip = String(settings.skip ?? '');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(start) || !Number.isInteger(count) || count < 3 || count > 8) throw Error('Choose a start time and three to eight options.');
  const dateParts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(now));
  const part = type => dateParts.find(p => p.type === type).value;
  const today = Date.parse(part('year') + '-' + part('month') + '-' + part('day') + 'T12:00:00Z');
  const days = mode === 'weekends' ? [5, 6, 0] : [1, 2, 3, 4], options = [];
  for (let offset = 0; offset < 60 && options.length < count; offset++) {
    const base=settings.weekStart?Date.parse(settings.weekStart+'T12:00:00Z'):today;
    const date = new Date(base + offset * 86400000), day = date.getUTCDay();
    if(settings.weekEnd && date.toISOString().slice(0,10)>settings.weekEnd)break;
    if (!days.includes(day) || String(day) === skip) continue;
    const value = date.toISOString().slice(0, 10) + 'T' + start;
    const instants = EnkaiTime.candidates(value, zone);
    // Leave ambiguous wall times for manual entry, where the occurrence picker is shown.
    if (instants.length === 1 && Date.parse(instants[0]) > now) options.push(value);
  }
  if (options.length !== count) throw Error('Choose another start time.');
  return options;
}
function fillWizardTimes(form, mode, settings) {
  const options = nextEvenings(mode, form.querySelector('[name=timeZone]').value, settings);
  form.querySelector('#time-options').innerHTML = options.map(value => timeInput(value)).join('');
  const dateMode = form.querySelector('[name=dateMode]');
  if (dateMode) dateMode.value = 'poll';
  form.querySelector('[data-action=add-time]').hidden = false;
  wizardTimeSettings.set(form, { ...settings, mode });
  for (const chip of form.querySelectorAll('[data-action=private-time-chip]')) chip.setAttribute('aria-pressed', String(chip.dataset.id === mode));
  updateTimeInputs(form); persistOpenDraft();
}
function openTimeAdjust(form) {
  const settings = wizardTimeSettings.get(form) || { mode: 'weeknights', start: '19:00', count: 4, skip: '' };
  const start = form.querySelector('[name=time]')?.value.slice(11, 16) || settings.start;
  openDeviceSheet('Adjust candidate times', '<form class="stack" data-form="private-adjust"><label>Start time<input type="time" name="start" required value="' + escape(start) + '"></label>' +
    '<label>Number of options<select name="count">' + [3,4,5,6,7,8].map(n => '<option ' + (n === Number(settings.count) ? 'selected' : '') + '>' + n + '</option>').join('') + '</select></label>' +
    '<label>Skip a weekday<select name="skip"><option value="">None</option>' + ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'].map((day, n) => '<option value="' + n + '" ' + (String(n) === String(settings.skip) ? 'selected' : '') + '>' + day + '</option>').join('') + '</select></label>' +
    '<button type="button" data-action="private-cancel">Cancel</button><div class="pinned-action"><button type="submit" class="primary">Apply</button></div></form>', { form, mode: settings.mode });
}
function applyTimeAdjust(sheet) {
  const data = new FormData(sheet), settings = { start: data.get('start'), count: Number(data.get('count')), skip: data.get('skip') };
  const { form, mode } = deviceSheet;
  // Validate before restoring the wizard, so invalid input keeps the sheet editable.
  nextEvenings(mode, form.querySelector('[name=timeZone]').value, settings);
  closeDeviceSheet(); fillWizardTimes(form, mode, settings);
}
