'use strict';

// Device data has no API adapter. Dinner forms explicitly copy only dinner fields.
const privatePlacesKey = 'enkai-private-places-v1';
const planningPreferencesKey = 'enkai-planning-preferences-v1';
let privatePlaces;
let deviceSheet = null;
function readDevice(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; }
}
function writeDevice(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch { throw Error('This browser could not save your changes.'); }
}
function placeLists() {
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
function persistPlaceLists() { writeDevice(privatePlacesKey, placeLists()); }
function lastPlaceList() { const data = placeLists(); return data.lists.find(l => l.id === data.lastList) || data.lists[0]; }
function createPlaceList(name) {
  name = String(name).trim().slice(0, 60);
  if (!name) throw Error('Enter a list name.');
  const list = { id: crypto.randomUUID(), name, places: [] };
  placeLists().lists.push(list); placeLists().lastList = list.id; persistPlaceLists(); return list;
}
function renamePlaceList(id, name) {
  name = String(name).trim().slice(0, 60);
  if (!name) throw Error('Enter a list name.');
  const list = placeLists().lists.find(l => l.id === id);
  if (list) { list.name = name; persistPlaceLists(); }
}
function deletePlaceList(id) {
  const data = placeLists();
  data.lists = data.lists.filter(l => l.id !== id);
  if (!data.lists.length) data.lists.push({ id: 'places-to-try', name: 'Places to try', places: [] });
  if (!data.lists.some(l => l.id === data.lastList)) data.lastList = data.lists[0].id;
  persistPlaceLists();
}
function sameSavedPlace(a, b) {
  return a.placeId && b.placeId ? a.placeId === b.placeId :
    a.name.toLocaleLowerCase() === b.name.toLocaleLowerCase() && a.location === b.location;
}
function findSavedPlace(place) {
  for (const list of placeLists().lists) {
    const saved = list.places.find(p => sameSavedPlace(p, place));
    if (saved) return { list, place: saved };
  }
  return null;
}
function savePrivatePlace(place, listId = lastPlaceList().id, note = '') {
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
  if (list) { list.places = list.places.filter(p => p.id !== id); persistPlaceLists(); }
}
function privateSaveControl(place) {
  const saved = Boolean(findSavedPlace(place));
  return '<span class="private-save"><button type="button" data-action="private-save" data-place="' + escape(JSON.stringify(place)) +
    '" aria-pressed="' + saved + '">' + (saved ? 'Saved · Edit or remove' : 'Save place') + '</button><span data-save-followup></span></span>';
}
function refreshPrivateSaveControls() {
  for (const scope of [root, panel]) for (const button of scope.querySelectorAll('[data-action=private-save]')) {
    const saved = Boolean(findSavedPlace(JSON.parse(button.dataset.place)));
    button.textContent = saved ? 'Saved · Edit or remove' : 'Save place'; button.setAttribute('aria-pressed', String(saved));
    button.parentElement.querySelector('[data-save-followup]').replaceChildren();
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
  previous.focus?.focus();
  return previous;
}
function listSelect(selected) {
  return '<label>List<select name="list">' + placeLists().lists.map(l => '<option value="' + escape(l.id) + '" ' +
    (l.id === selected ? 'selected' : '') + '>' + escape(l.name) + '</option>').join('') + '</select></label>';
}
function editPrivatePlace(listId, id) {
  const list = placeLists().lists.find(l => l.id === listId), place = list?.places.find(p => p.id === id);
  if (!place) return;
  openDeviceSheet('Saved place', '<form class="stack" data-form="private-place"><h3>' + escape(place.name) + '</h3><p>Saved on this device</p>' +
    listSelect(listId) + '<label>Note<textarea name="note" maxlength="500">' + escape(place.note) + '</textarea></label>' +
    (place.interested?.length ? '<p>Previous companion notes: ' + escape(place.interested.join(', ')) + '</p>' : '') +
    '<button class="primary">Save changes</button><button type="button" data-action="private-remove">Remove from list</button>' +
    '<button type="button" data-action="private-cancel">Cancel</button></form>', { listId, place });
}
function privateListsMarkup() {
  return '<div class="row spread"><h2>Your place lists</h2><button class="primary" data-action="wish-new">Add a restaurant</button>' +
    '<button data-action="private-list-new">New list</button></div><p class="muted">Saved on this device. Only you can see these lists and notes.</p><div class="stack">' +
    placeLists().lists.map(list => '<section class="card stack"><h3>' + escape(list.name) + '</h3><div class="row">' +
      '<button data-action="private-list-rename" data-id="' + escape(list.id) + '">Rename list</button><button data-action="private-list-delete" data-id="' + escape(list.id) + '">Delete list</button></div>' +
      list.places.map(p => '<article class="stack"><h4>' + escape(p.name) + '</h4><small>' + escape(p.location) + '</small>' +
        (p.note ? '<p>' + escape(p.note) + '</p>' : '') + '<div class="row"><button data-action="private-edit" data-id="' + escape(p.id) + '" data-list="' + escape(list.id) + '">Edit or remove</button>' +
        '<button data-action="wish-date" data-id="' + escape(p.id) + '">Plan a dinner here</button></div></article>').join('') +
      (!list.places.length ? '<p class="muted">Add a restaurant you’d like to visit. You can also save restaurants from the restaurant shortlist in Discover.</p><button type="button" data-view="discover">Explore restaurants</button>' : '') + '</section>').join('') + '</div>';
}
function fromYourListsMarkup() {
  syncGuideSaves();
  return '<details><summary>From your lists</summary><p>Saved on this device</p>' + placeLists().lists.map(list => '<div class="stack"><h4>' + escape(list.name) + '</h4>' +
    list.places.map(p => '<button type="button" data-action="private-use-place" data-list="' + escape(list.id) + '" data-id="' + escape(p.id) + '">' + escape(p.name) + '</button>').join('') + '</div>').join('') + '</details>';
}
function planningPreferences() {
  const p = readDevice(planningPreferencesKey, {});
  return { duration: durations.includes(p.duration) ? p.duration : 90,
    areas: Array.isArray(p.areas) ? p.areas.filter(a => typeof a === 'string').slice(0, 5) : [],
    group: typeof p.group === 'string' ? p.group : '' };
}
function setPlanningPreferences(duration, areas, group) {
  if (!durations.includes(Number(duration))) throw Error('Choose a duration.');
  areas = String(areas).split('\n').map(a => a.trim()).filter(Boolean);
  if (areas.length > 5 || areas.some(a => a.length > 120)) throw Error('Enter up to five areas, each up to 120 characters.');
  const validGroup = socialData.groups.some(g => g.id === group) || (!socialData.loaded && group === planningPreferences().group);
  writeDevice(planningPreferencesKey, { duration: Number(duration), areas, group: validGroup ? group : '' });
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
    '<label>Preferred areas, one per line (up to 5)<textarea name="areas" maxlength="604" rows="5">' + escape(p.areas.join('\n')) + '</textarea></label>' +
    '<label>Default group<select name="group" ' + (groupsReady ? '' : 'disabled') + '><option value="">No default group</option>' + socialData.groups.map(g => '<option value="' + escape(g.id) + '" ' + (p.group === g.id ? 'selected' : '') + '>' + escape(g.title) + '</option>').join('') + '</select></label>' +
    (groupsReady ? '' : '<small>Groups could not be loaded. Your existing default group will be kept. Reopen preferences to try again.</small>') +
    '<button class="primary">Save preferences</button><button type="button" data-action="private-preferences-clear">Clear preferences</button><button type="button" data-action="private-cancel">Cancel</button></form>');
}
function privateAction(action, id, button) {
  switch (action) {
    case 'private-time-chip': {
      const form = panel.querySelector('.wizard');
      const settings = wizardTimeSettings.get(form) || { start: '19:00', count: 4, skip: '' };
      const start = form.querySelector('[name=time]')?.value.slice(11, 16) || settings.start;
      fillWizardTimes(form, id, { ...settings, start }); break;
    }
    case 'private-adjust': openTimeAdjust(panel.querySelector('.wizard')); break;
    case 'private-duration': {
      const form = panel.querySelector('.wizard'); form.querySelector('[name=duration]').value = id;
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
      openDeviceSheet(list ? 'Rename list' : 'New list', '<form class="stack" data-form="private-list" data-id="' + escape(list?.id || '') + '"><label>List name<input name="name" maxlength="60" required value="' + escape(list?.name) + '"></label><button class="primary">Save list</button><button type="button" data-action="private-cancel">Cancel</button></form>'); break;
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
    case 'private-preferences': setPlanningPreferences(value('duration'), value('areas'), form.dataset.groupsReady === 'false' ? planningPreferences().group : value('group')); break;
    case 'private-adjust': return applyTimeAdjust(form);
  }
  closeDeviceSheet();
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
    const date = new Date(today + offset * 86400000), day = date.getUTCDay();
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
