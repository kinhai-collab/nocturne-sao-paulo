/* Shared, side-effect-free dinner state for the UI and future agents. */
(function (root) {
  'use strict';
  const reservationLabels = Object.freeze({
    Unbooked: 'Not reserved yet', Booked: 'Reserved', Confirmed: 'Reservation reconfirmed',
    'In-person booking only': 'Walk-in only',
  });
  const naming = typeof module !== 'undefined' && module.exports ? require('./meal-name.js') : root.EnkaiMealName;
  function derive(meal, { now = Date.now(), role = meal.organizer ? 'organizer' : 'guest', zone = meal.timeZone } = {}) {
    if (meal.hostRemoved) role = 'guest';
    // Legacy responses are deliberately ignored, even when present in a cache.
    const hasOtherResponses = meal.hasOtherResponses === true;
    const tallies = { restaurants: !meal.restaurant && !meal.cancelled && Array.isArray(meal.restaurantTallies)
      ? meal.restaurantTallies.map(row => ({ value: row.value, count: row.count })) : [] };
    const top = Math.max(0, ...tallies.restaurants.map(row => row.count));
    const restaurantLeaders = top ? tallies.restaurants.filter(row => row.count === top) : [];
    const final = Boolean(meal.selectedTime && meal.restaurant);
    let stage = meal.cancelled ? 'cancelled'
      : meal.selectedTime && Date.parse(meal.selectedTime) + (Number(meal.duration) || 90) * 60000 <= Number(new Date(now)) ? 'past'
      : !meal.selectedTime ? 'choosing-date'
      : !meal.restaurant ? (meal.restaurants?.length ? 'choosing-restaurant' : 'needs-restaurant-options')
      : role === 'guest' && (!meal.myVote?.attendance || meal.myVote.needsReconfirmation) ? 'rsvp-needed'
      : !meal.status || meal.status === 'Unbooked' ? 'reservation-needed' : 'confirmed';
    const statusLabel = stage === 'past' ? 'Past ' + naming.mealName(meal.selectedTime, zone).toLowerCase()
      : ({ cancelled: 'Cancelled', 'choosing-date': 'Choosing a date',
      'choosing-restaurant': 'Choosing a restaurant', 'needs-restaurant-options': 'Choosing a restaurant',
      'reservation-needed': reservationLabels.Unbooked, 'rsvp-needed': reservationLabels[meal.status || 'Unbooked'],
      confirmed: reservationLabels[meal.status] })[stage] || 'Reserved';
    const action = (id, label, hint = '') => ({ id, label, hint });
    let nextAction = null;
    if (stage !== 'cancelled' && stage !== 'past') {
      if (role === 'guest') {
        if (final) nextAction = action('respond', meal.myVote?.attendance && !meal.myVote.needsReconfirmation ? 'Change my RSVP' : 'RSVP');
        else if (!meal.selectedTime || (!meal.restaurant && meal.restaurants?.length)) nextAction = action('respond', 'Share your availability', 'RSVP opens once the date and restaurant are set.');
      } else if (stage === 'needs-restaurant-options') nextAction = action('find-place', 'Find a place');
      else if (stage === 'reservation-needed') nextAction = action('record-reservation', 'Record your reservation');
      else if (stage === 'confirmed' || !hasOtherResponses) nextAction = action('share-invitation', 'Share invitation');
      else if (stage === 'choosing-date') nextAction = action('pick-date', 'Pick the date', 'Find a time, or choose one yourself.');
      else nextAction = action('pick-restaurant', 'Pick the restaurant', 'Review the restaurant choices.');
    }
    return { stage, statusLabel, role, nextAction, tallies, hasOtherResponses,
      ...(role === 'organizer' && meal.agentResult ? { agentResult: meal.agentResult } : {}),
      leadingRestaurant: restaurantLeaders.length === 1 ? restaurantLeaders[0].value : null,
      tiedRestaurants: restaurantLeaders.length > 1 ? restaurantLeaders.map(row => row.value) : [] };
  }
  const api = Object.freeze({ derive, reservationLabels });
  root.EnkaiDinnerState = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window === 'undefined' ? globalThis : window);

// Dashboard cards may be retained for one session. Full dinner details stay in memory.
(function (root) {
  'use strict';
  const prefix = 'enkai-dashboard-v1:';
  const photoPrefix = 'enkai-dinner-photos-v1:';
  const photoAge = 3 * 24 * 60 * 60 * 1000;
  const maxBytes = 150 * 1024;
  const maxAge = 7 * 24 * 60 * 60 * 1000;
  let active = null;

  const linkOrEmail = /[^\s@]@[^\s@]|\/\/[^\s/]|\b(?:https?|data|blob|file|mailto):|\bwww\./i;
  const assetPath = /(?:^|[\s("'=])(?:\.{0,2}[/\\]|(?:assets|photos|images|avatars|storage)[/\\])\S|\.(?:avif|bmp|gif|hei[cf]|ico|jpe?g|png|svg|tiff?|webp)\b|\?[^\s#?=]+=/i;
  function profileHandle(value) {
    return value === 'self' || typeof value === 'string' &&
      /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value) ? value : '';
  }
  function dashboardCacheSnapshot(meals, onRedaction) {
    function displayText(value) {
      if (typeof value !== 'string') return '';
      // A manually entered name can itself be a photo reference or contact detail.
      if (linkOrEmail.test(value) || assetPath.test(value)) {
        onRedaction?.();
        return '';
      }
      return value.trim();
    }
    return meals.filter(meal => meal && displayText(meal.id)).map(meal => {
      const summary = meal.dashboardGuests || goingSummary(meal);
      const avatars = summary.avatars.slice(0, 5).map(person => {
        const status = ['Host', 'Going', 'Invited'].includes(person.status) ? person.status : 'Going';
        const name = displayText(person.name) || 'Enkai member';
        const handle = profileHandle(person.handle);
        return handle ? {name, handle, status} : {name, status};
      });
      const hostName = displayText(meal.hostName);
      const restaurant = displayText(meal.restaurant);
      const leader = !restaurant && meal.restaurants?.includes(meal.photoRestaurant) ? displayText(meal.photoRestaurant) : '';
      const hostRemoved = meal.hostRemoved === true;
      const organizer = meal.organizer === true;
      return {
        id: displayText(meal.id),
        version: Number.isSafeInteger(meal.version) ? meal.version : 0,
        title: displayText(meal.title),
        selectedTime: displayText(meal.selectedTime),
        timeZone: displayText(meal.timeZone),
        duration: Number.isFinite(meal.duration) ? meal.duration : 90,
        restaurant,
        restaurants: !restaurant && Array.isArray(meal.restaurants) ? meal.restaurants.map(displayText).filter(Boolean) : [],
        ...(leader ? {photoRestaurant: leader} : {}),
        location: displayText(meal.location),
        status: displayText(meal.status),
        organizer,
        cancelled: meal.cancelled === true,
        hostRemoved,
        hostName: hostRemoved ? '' : hostName === 'Your host' ? hostName : hostName.split(/\s+/)[0],
        hostProfile: hostRemoved ? '' : profileHandle(meal.hostProfile),
        // The pill only needs this decision, never an attendance choice or ballot.
        needsReply: typeof meal.needsReply === 'boolean' ? meal.needsReply :
          Boolean((!organizer || hostRemoved) && restaurant && meal.selectedTime &&
            (!meal.myVote?.attendance || meal.myVote.needsReconfirmation)),
        hasPhoto: meal.hasPhoto === true,
        venues: Array.isArray(meal.venues) ? meal.venues.filter(v => v && displayText(v.name))
          .map(v => ({name: displayText(v.name), placeId: displayText(v.placeId)})) : [],
        dashboardGuests: {
          going: Number.isSafeInteger(summary.going) && summary.going >= 0 ? summary.going : 0,
          invited: Number.isSafeInteger(summary.invited) && summary.invited >= 0 ? summary.invited : 0,
          avatars,
        },
      };
    });
  }
  function matchesSnapshot(fresh, displayedSnapshot) {
    let redacted = false;
    const snapshot = dashboardCacheSnapshot(fresh, () => { redacted = true; });
    return !redacted && JSON.stringify(snapshot) === JSON.stringify(displayedSnapshot);
  }

  function storageFor(persistent) {
    try { return persistent ? localStorage : sessionStorage; } catch { return null; }
  }
  function forEachKey(visit) {
    for (const persistent of [false, true]) {
      const storage = storageFor(persistent);
      try {
        for (let i = (storage?.length || 0) - 1; i >= 0; i--) {
          const key = storage.key(i);
          if (key?.startsWith(prefix) || key?.startsWith(photoPrefix)) visit(storage, key);
        }
      } catch { /* Storage can be disabled independently in each tier. */ }
    }
  }
  function hasEntries() {
    let found = false;
    forEachKey(() => { found = true; });
    return found;
  }
  function purge(keep) {
    forEachKey((storage, key) => {
      if (keep?.owner && storage === storageFor(true) && key === photoPrefix + keep.owner) return;
      if (storage !== keep?.storage || key !== keep?.key) storage.removeItem(key);
    });
  }
  function clear() {
    active = null;
    purge(null);
  }
  function current(selection) {
    if (!selection || selection !== active) return false;
    try {
      const saved = selection.getSession();
      if (saved?.token === selection.token && saved.persistent === selection.persistent) return true;
      // Another tab changed the remembered session. Remove only this old session's entry.
      if (selection.key) selection.storage?.removeItem(selection.key);
      if (selection.owner) storageFor(true)?.removeItem(photoPrefix + selection.owner);
    } catch { /* An unreadable session cannot authorize cache access. */ }
    active = null;
    return false;
  }
  async function selectSession(token, persistent, getSession) {
    if (!token) { clear(); return; }
    const selection = {storage: storageFor(persistent), token, persistent, getSession, key: null, owner: null};
    active = selection;
    try {
      selection.ready = crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
      const digest = await selection.ready;
      const hash = Array.from(new Uint8Array(digest, 0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
      selection.owner = hash;
      selection.key = prefix + hash;
      if (current(selection)) purge(selection);
    } catch {
      if (current(selection)) clear();
    }
  }
  function read() {
    if (!active?.key || !active.storage) return null;
    const selection = active;
    const {storage, key, owner} = selection;
    try {
      if (!current(selection)) return null;
      const raw = storage.getItem(key);
      if (raw === null) return null;
      const payload = JSON.parse(raw);
      if (payload?.owner !== owner) { purge(null); return null; }
      const age = Date.now() - payload.savedAt;
      if (Object.keys(payload).length === 4 && payload.v === 1 && Number.isFinite(payload.savedAt) && age >= 0 && age < maxAge &&
          Array.isArray(payload.meals) && new TextEncoder().encode(raw).length <= maxBytes) {
        // Accept only data this whitelist could have produced, including after storage corruption.
        const meals = dashboardCacheSnapshot(payload.meals);
        if (JSON.stringify(payload.meals) === JSON.stringify(meals)) return current(selection) ? meals : null;
      }
    } catch { /* Malformed, unavailable or outdated data falls back to a cold start. */ }
    try { storage.removeItem(key); } catch {}
    return null;
  }

  function fitToBudget(payload) {
    const encoder = new TextEncoder();
    let size = encoder.encode(JSON.stringify(payload)).length;
    if (size <= maxBytes) return true;
    const past = payload.meals.map((meal, i) => ({i, time: Date.parse(meal.selectedTime)}))
      .filter(row => row.time < payload.savedAt).sort((a, b) => a.time - b.time);
    const removed = new Set();
    for (const {i} of past) {
      const comma = removed.size + 1 < payload.meals.length ? 1 : 0;
      size -= encoder.encode(JSON.stringify(payload.meals[i])).length + comma;
      removed.add(i);
      if (size <= maxBytes) break;
    }
    if (size > maxBytes) return false;
    payload.meals = payload.meals.filter((_, i) => !removed.has(i));
    return true;
  }
  async function save(meals, token) {
    const selection = active;
    if (!selection?.storage || selection.token !== token || !Array.isArray(meals)) return;
    try {
      if (!selection.key) await selection.ready;
      if (!current(selection) || !selection.key) return;
      const payload = {v: 1, owner: selection.owner, savedAt: Date.now(), meals: dashboardCacheSnapshot(meals)};
      if (!fitToBudget(payload) || JSON.stringify(read()) === JSON.stringify(payload.meals) || !current(selection)) return;
      selection.storage.setItem(selection.key, JSON.stringify(payload));
      // Catch a session change in another tab that overlapped the synchronous storage write.
      current(selection);
    } catch { /* Cache storage is optional, including quota and private-mode failures. */ }
  }
  function photoEntries(token) {
    const selection = active;
    if (!selection?.owner || selection.token !== token || !current(selection)) return;
    const storage = storageFor(true);
    if (!storage) return;
    const key = photoPrefix + selection.owner;
    let entries = [];
    try {
      const raw = JSON.parse(storage.getItem(key));
      if (Array.isArray(raw)) {
        const now = Date.now();
        entries = raw.filter(row => row && Number.isFinite(row.at) && now >= row.at && now - row.at < photoAge);
        if (entries.length !== raw.length) storage.setItem(key, JSON.stringify(entries));
      }
    } catch { /* A malformed or unavailable cache is a miss. */ }
    return {storage, key, entries, selection};
  }
  function readPhoto(token, planId, restaurant, placeId) {
    return photoEntries(token)?.entries.find(row =>
      row.planId === planId && row.restaurant === restaurant && row.placeId === placeId);
  }
  async function savePhoto(token, entry) {
    const selection = active;
    if (!selection || selection.token !== token) return;
    if (!selection.owner) {
      try { await selection.ready; } catch { return; }
      if (selection !== active) return;
    }
    const store = photoEntries(token);
    if (!store) return;
    const entries = store.entries.filter(row => row.planId !== entry.planId);
    entries.push(entry);
    entries.sort((a, b) => a.at - b.at);
    try {
      store.storage.setItem(store.key, JSON.stringify(entries.slice(-60)));
      current(store.selection);
    } catch { /* Keep the in-memory photo when the device is full. */ }
  }
  function dropPhoto(token, planId, restaurant, placeId, url) {
    const store = photoEntries(token);
    if (!store) return;
    const entries = store.entries.filter(row => !(row.planId === planId && row.restaurant === restaurant &&
      row.placeId === placeId && row.photo?.url === url));
    if (entries.length !== store.entries.length) {
      try { store.storage.setItem(store.key, JSON.stringify(entries)); } catch {}
    }
  }
  root.EnkaiDashboardCache = Object.freeze({dashboardCacheSnapshot, matchesSnapshot, selectSession, hasEntries,
    read, save, clear, readPhoto, savePhoto, dropPhoto});
})(typeof window === 'undefined' ? globalThis : window);
