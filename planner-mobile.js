'use strict';

const planDraftKey = 'enkai-plan-draft';
const responseDraftKey = 'enkai-response-draft';
let wizardStep = 0;
let responseReceipt = '';
const guideImportMarkerPrefix = 'enkai-guide-imported-v1:';
let guideImportInFlight = false;
function syncGuideSaves() {
  if (credential) {
    state.wishes = [];
    if (!accountListsCurrent() || !accountPlaces.loaded || listsReadOnly() || guideImportInFlight) return;
  }
  const favourites={};
  for(const key of ['mesa-favorites','nocturne-beyond-saved','nocturne-ontario-saved']) {
    try {favourites[key]=new Set(JSON.parse(localStorage.getItem(key)||'[]'));} catch {favourites[key]=new Set();}
  }
  if (credential) return importAccountGuideSaves(favourites);
  const data=placeLists();
  data.guideSeen ||= {};
  let changed=false;
  for(const v of window.ENKAI_VENUES||[]) {
    const key=v.savedKey+':'+v.id, selected=favourites[v.savedKey]?.has(v.id);
    // Import on a guide-save transition. Removing a guide heart never deletes a private note.
    if(selected && !data.guideSeen[key] && !findSavedPlace({name:v.name,location:v.location})) {
      data.lists[0].places.push({id:crypto.randomUUID(),name:v.name,location:v.location,interested:[]});
      changed=true;
    }
    if(data.guideSeen[key]!==Boolean(selected))changed=true;
    data.guideSeen[key]=Boolean(selected);
  }
  if(changed)try {persistPlaceLists();} catch {message('This browser could not save your changes.');}
  state.wishes=data.lists.flatMap(l=>l.places);
}
async function importAccountGuideSaves(favourites) {
  const owner = accountPlaces, account = owner.account;
  const stillCurrent = () => owner === accountPlaces && owner.account === account && accountListsCurrent();
  const markerKey = guideImportMarkerPrefix + account;
  guideImportInFlight = true;
  try {
    for (const venue of window.ENKAI_VENUES || []) {
      if (!favourites[venue.savedKey]?.has(venue.id)) continue;
      const key = venue.savedKey + ':' + venue.id;
      if (readDevice(markerKey, {})[key] === true) continue;
      const place = {name:venue.name, location:venue.location || ''};
      if (!findSavedPlace(place)) {
        let list = owner.data.lists.find(l => l.name.toLowerCase() === 'places to try');
        if (!list) {
          list = await createPlaceList('Places to try');
          if (!stillCurrent()) return;
        }
        // Creating a list returns a fresh snapshot, which may include a concurrent save.
        if (!findSavedPlace(place)) {
          await accountListWrite('list-save', {id:list.id, version:list.version, place, guideHeart:true});
          if (!stillCurrent()) return;
        }
      }
      writeDevice(markerKey, {...readDevice(markerKey, {}), [key]:true});
    }
  } catch {
    // Keep completed receipts. Retry the unmarked hearts on the next list load.
  } finally {
    guideImportInFlight = false;
    // A different session may have finished loading its lists while this write was pending.
    if (owner !== accountPlaces && accountListsCurrent()) syncGuideSaves();
  }
}
function updateSelectedRestaurants() {
  const input=panel.querySelector('[name=restaurants]'),target=panel.querySelector('[data-selected-restaurants]');
  if(!input||!target)return;
  target.innerHTML=input.value.split('\n').map(n=>n.trim()).filter(Boolean).map(name=>'<button type="button" data-action="remove-restaurant" data-name="'+escape(name)+'" aria-label="Remove '+escape(name)+'">'+escape(name)+' ×</button>').join('');
}
function guideVenue(name, city) {
  const region=EnkaiTime.guessZone(city)==='America/Sao_Paulo'?'Brazil':EnkaiTime.guessZone(city)==='America/Toronto'?'Ontario':'';
  return (window.ENKAI_VENUES||[]).find(v=>region===v.region && v.name.toLocaleLowerCase()===String(name).toLocaleLowerCase());
}
function venueImage(name,city) {
  const v=guideVenue(name,city);
  return v?.image?'<figure class="dinner-photo"><img src="'+escape(v.image)+'" alt="'+escape(name)+'" loading="eager" fetchpriority="high"><figcaption><a href="'+escape(v.source)+'" target="_blank" rel="noopener">Photo source ↗</a></figcaption></figure>':'';
}
let dinnerPhotoSession;
function clearDinnerPhotos() {
  dinnerPhotoSession = null;
  if (typeof root !== 'undefined') disconnectDashboardPhotos(true);
}
function currentDinnerPhotos() {
  if (dinnerPhotoSession?.token !== credential) {
    dinnerPhotoSession = {token: credential, entries: new Map()};
  }
  return dinnerPhotoSession;
}
function dinnerPhotoFresh(entry) {
  const age = Date.now() - entry.at;
  return entry.request || age >= 0 && age < (entry.fromDevice ? 3 * 86400_000 : entry.photo ? 15 * 60_000 : 60_000);
}
function samePhotoVenue(venue, restaurant, second) {
  if (!venue || venue.restaurant !== restaurant) return false;
  const first = venue.mapsUrl;
  if (first === second) return true;
  if (venue.strictPlace) return false;
  // A successful lookup adds a place ID on the next refresh of this same dinner.
  const a = new URL(first), b = new URL(second);
  if (a.searchParams.has('query_place_id') && b.searchParams.has('query_place_id')) return false;
  a.searchParams.delete('query_place_id');
  b.searchParams.delete('query_place_id');
  return a.href === b.href;
}
function cachedDinnerPhoto(id, mapsUrl, restaurant, skipDevice = false) {
  const {entries} = currentDinnerPhotos();
  const entry = entries.get(id);
  if (samePhotoVenue(entry, restaurant, mapsUrl) && dinnerPhotoFresh(entry) && !(skipDevice && entry.fromDevice)) {
    if (mapsUrl.includes('query_place_id=')) entry.mapsUrl = mapsUrl;
    return entry;
  }
  if (skipDevice || !credential || id.startsWith('invite:')) return;
  const stored = globalThis.EnkaiDashboardCache?.readPhoto?.(credential, id, restaurant, photoPlaceId(mapsUrl));
  if (!validDinnerPhoto(stored?.photo) || !Number.isInteger(stored.attempt) || stored.attempt < 0 || stored.attempt > 2) return;
  const photo = {...dinnerPhotoFields(stored.photo), attempt:stored.attempt, fromDevice:true};
  const restored = {restaurant, mapsUrl, photo, attempt:stored.attempt, at:stored.at, fromDevice:true, strictPlace:true};
  entries.set(id, restored);
  return restored;
}
function openPhotoView(previous, id, restaurant, mapsUrl) {
  const session = currentDinnerPhotos();
  if (previous?.session === session && previous.id === id && samePhotoVenue(previous, restaurant, mapsUrl)) return previous;
  return {session, id, restaurant, mapsUrl, strictPlace:Boolean(credential), attempt:0, exhausted:false};
}
function validDinnerPhoto(photo) {
  return typeof photo?.url === 'string' && /^https:\/\//.test(photo.url) &&
    (photo.kind === 'website' || /^https:\/\/([\w-]+\.)*googleusercontent\.com\//.test(photo.url));
}
function photoPlaceId(mapsUrl) {
  return new URL(mapsUrl).searchParams.get('query_place_id') || '';
}
function dinnerPhotoFields(photo) {
  const safeLink = value => typeof value === 'string' && /^https:\/\//i.test(value) ? value : '';
  const authors = Array.isArray(photo.authors) ? photo.authors.filter(author => typeof author?.name === 'string')
    .slice(0, 10).map(({name, uri}) => ({name, uri:safeLink(uri)})) : [];
  return {url:photo.url, kind:photo.kind === 'website' ? 'website' : 'google', authors, source:safeLink(photo.source)};
}
function discardDinnerPhoto(id, restaurant, mapsUrl, url, fromDevice) {
  const {entries} = currentDinnerPhotos();
  const entry = entries.get(id);
  // An older DOM node can fail after another surface has already refreshed its photo.
  if (entry && samePhotoVenue(entry, restaurant, mapsUrl)) {
    if (entry.photo?.url !== url || Boolean(entry.fromDevice) !== fromDevice) return;
    entries.delete(id);
  }
  if (credential && !id.startsWith('invite:'))
    globalThis.EnkaiDashboardCache?.dropPhoto?.(credential, id, restaurant, photoPlaceId(mapsUrl), url);
}
function photoCacheId({id, invite}) {
  return id || 'invite:' + invite;
}
function requestDinnerPhoto(payload, mapsUrl, restaurant, attempt = 0, skipDevice = false) {
  const id = photoCacheId(payload);
  const cached = cachedDinnerPhoto(id, mapsUrl, restaurant, skipDevice);
  if (cached && cached.attempt >= attempt) return cached.request || cached.photo;
  const session = currentDinnerPhotos(), {entries} = session;
  const entry = {restaurant, mapsUrl, attempt, strictPlace:Boolean(credential && payload.id)};
  entries.set(id, entry);
  entry.request = api(payload.invite ? 'preview-photo' : 'dinner-photo', {...payload, attempt}).then(async result => {
    // A vote or host edit may have changed the winner since this view was drawn.
    if (result.photoRestaurant && result.photoRestaurant !== restaurant) return;
    if (result.photo === null) entry.photo = null;
    if (validDinnerPhoto(result.photo)) {
      // A failed media request may already have advanced past the requested index.
      if (Number.isInteger(result.attempt) && result.attempt >= attempt && result.attempt <= 2) entry.attempt = result.attempt;
      const photo = dinnerPhotoFields(result.photo);
      entry.photo = {...photo, attempt:entry.attempt};
      if (payload.id && session === dinnerPhotoSession && session.token === credential && entries.get(id) === entry) {
        await globalThis.EnkaiDashboardCache?.savePhoto?.(credential, {planId:id, restaurant, placeId:photoPlaceId(mapsUrl),
          photo, attempt:entry.attempt, at:Date.now()});
      }
    }
    return entry.photo;
  }).catch(error => {
    if (error.status === 429 || error.status === 502) entry.photo = null;
  }).finally(() => {
    delete entry.request;
    entry.at = Date.now();
    if (entry.photo === undefined && entries.get(id) === entry) entries.delete(id);
    for (const [key, value] of entries) {
      if (!dinnerPhotoFresh(value)) entries.delete(key);
    }
  });
  return entry.request;
}
function hasLiveDinnerPhoto(meal) {
  const name = photoRestaurant(meal);
  return Boolean(name && !guideVenue(name, photoLocation(meal))?.image);
}
function dinnerPhotoLink(mapsUrl) {
  return '<a href="'+escape(mapsUrl)+'" target="_blank" rel="noopener noreferrer">View photos on Google Maps ↗</a>';
}
function dinnerPhotoFigure(photo, restaurant, detail = false) {
  const googleCredit = photo.kind === 'website' ? '' : '<span class="google-maps-credit" translate="no">Google Maps</span>';
  const authors = (photo.authors || []).map(author => '<span>Photo: ' + (author.uri
    ? '<a href="'+escape(author.uri)+'" target="_blank" rel="noopener noreferrer">'+escape(author.name)+'</a>'
    : escape(author.name)) + '</span>').join('');
  const original = detail && photo.kind !== 'website';
  const source = photo.source ? '<a href="'+escape(photo.source)+'" target="_blank" rel="noopener noreferrer"'+
    (original ? ' aria-label="View original photo"' : '')+'>'+
    (photo.kind === 'website' ? 'Image: restaurant website' : original ? 'Original photo' : 'View original photo')+' ↗</a>' : '';
  return '<figure><img src="'+escape(photo.url)+'" alt="'+escape(restaurant || 'Restaurant')+
    '" loading="eager" fetchpriority="high" decoding="async" referrerpolicy="no-referrer"><figcaption>'+
    googleCredit+authors+source+'</figcaption></figure>';
}
function dinnerPhotoMarkup(meal, {detail = false} = {}) {
  const restaurant = photoRestaurant(meal);
  if (!restaurant) return '';
  const guide = venueImage(restaurant,photoLocation(meal));
  if (guide) return guide;
  const mapsUrl = venueMaps(restaurant, meal);
  const photo = cachedDinnerPhoto(photoCacheId(meal), mapsUrl, restaurant)?.photo;
  const content = photo ? dinnerPhotoFigure(photo, restaurant, detail) : detail ? '' :
    '<p class="photo-loading" role="status">Opening restaurant photo…</p>'+dinnerPhotoLink(mapsUrl);
  return '<div class="live-dinner-photo" data-live-dinner-photo data-restaurant="'+escape(restaurant)+
    '" data-maps-url="'+escape(mapsUrl)+'"'+(detail?' data-detail-photo':'')+
    (photo?' data-attempt="'+photo.attempt+'" data-source="'+escape(photo.kind || 'google')+'"':'')+
    (photo?.fromDevice?' data-device-photo':'')+'>'+content+'</div>';
}
async function loadDinnerPhoto(container, payload) {
  const slot = container.querySelector('[data-live-dinner-photo]');
  if (!slot) { container.heroPhotoView = null; return; }
  if (slot.dataset.loading) return;
  slot.dataset.loading = 'true';
  const {mapsUrl, restaurant} = slot.dataset;
  const view = container.heroPhotoView = openPhotoView(container.heroPhotoView, photoCacheId(payload), restaurant, mapsUrl);
  const {session} = view;
  const current = () => slot.isConnected && container.open !== false && container.heroPhotoView === view &&
    session === dinnerPhotoSession && session.token === credential;
  const fallback = () => { slot.innerHTML = slot.dataset.detailPhoto === undefined ? dinnerPhotoLink(mapsUrl) : ''; };
  if (view.exhausted) { fallback(); return; }
  async function display(attempt, image, skipDevice = false) {
    if (!image) {
      const photo = await requestDinnerPhoto(payload, mapsUrl, restaurant, attempt, skipDevice);
      if (!current()) return;
      if (!validDinnerPhoto(photo)) { view.exhausted = true; fallback(); return; }
      attempt = photo.attempt;
      slot.dataset.source = photo.kind || 'google';
      if (photo.fromDevice) slot.dataset.devicePhoto = '';
      else delete slot.dataset.devicePhoto;
      slot.innerHTML = dinnerPhotoFigure(photo, restaurant, slot.dataset.detailPhoto !== undefined);
      image = slot.querySelector('img');
    }
    if (!image) return;
    function failed() {
      if (!current() || slot.querySelector('img') !== image) return;
      const fromDevice = slot.dataset.devicePhoto !== undefined;
      discardDinnerPhoto(photoCacheId(payload), restaurant, mapsUrl, image.getAttribute('src'), fromDevice);
      fallback();
      view.attempt = fromDevice ? attempt : attempt + 1;
      view.exhausted = view.attempt > 2 || (!fromDevice && slot.dataset.source === 'website');
      if (!view.exhausted) return display(view.attempt, null, fromDevice);
    }
    if (image.complete && !image.naturalWidth) return failed();
    image.addEventListener('error', failed, {once:true});
  }
  await display(Math.max(view.attempt, Number(slot.dataset.attempt) || 0), slot.querySelector('img'));
}
function dashboardDinnerPhoto(meal, venue) {
  if (venue?.image) return {url: venue.image, kind: 'guide'};
  const name = photoRestaurant(meal);
  // On web and iOS the observer reads both cache tiers only for visible cards.
  if (!meal.id || !name || dashboardPhotoObserver()) return null;
  return cachedDinnerPhoto(meal.id, venueMaps(name, meal), name)?.photo;
}
function nextUpPhotoMarkup(photo, defer = false, row = false) {
  const creditClass = row ? 'dash-thumb-credit' : 'next-up-credit google-maps-credit';
  const credit = photo.kind === 'google' ? '<span class="'+creditClass+'" translate="no">Google Maps</span>' : '';
  return '<img '+(row ? '' : 'class="next-up-photo" ')+(defer ? 'data-dashboard-src' : 'src')+'="'+escape(photo.url)+'"'+
    (row ? ' width="56" height="56"' : '')+' data-photo-kind="'+escape(photo.kind || 'google')+'" data-attempt="'+
    (photo.attempt || 0)+'"'+(photo.fromDevice ? ' data-device-photo' : '')+' alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">'+credit;
}
function dashboardPhotoObserver() {
  return globalThis.IntersectionObserver || globalThis.window?.IntersectionObserver;
}
function dashboardPhotosAllowed() {
  return credential && !state.dashboardStale && !panel.open && !document.hidden && !globalThis.navigator?.connection?.saveData;
}
function disconnectDashboardPhotos(resetViews = false) {
  root.dashboardPhotoWatch?.observer.disconnect();
  root.dashboardPhotoWatch = null;
  if (resetViews) {
    root.dashboardPhotoViews = null;
    root.nextPhotoView = null;
    root.queuedNextPhoto = null;
  }
}
function observeDashboardPhotos() {
  if (state.dashboardStale || !credential || invite || !['dashboard','polls'].includes(view)) return;
  const Observer = dashboardPhotoObserver();
  if (!Observer) {
    const next = root.querySelector('.next-up.no-photo');
    if (next) prefetchDinnerPhoto(next.dataset.id);
    return;
  }
  if (!dashboardPhotosAllowed() || root.dashboardPhotoWatch) return;
  const targets = root.querySelectorAll('.dash-row[data-live-photo] .dash-row-thumb, .next-up[data-live-photo]');
  if (!targets.length) return;
  const watch = {session:currentDinnerPhotos(), visible:new Set(), queued:new Set(), running:new Set()};
  root.dashboardPhotoWatch = watch;
  root.dashboardPhotoViews ??= new Map();
  watch.observer = new Observer(entries => {
    if (root.dashboardPhotoWatch !== watch) return;
    for (const {target, isIntersecting} of entries) {
      if (isIntersecting) {
        watch.visible.add(target);
        if (!target.querySelector('img[data-photo-kind]')) watch.queued.add(target);
      } else {
        watch.visible.delete(target);
        watch.queued.delete(target);
      }
    }
    drainDashboardPhotos();
  }, {rootMargin:'48px 0px'});
  for (const target of targets) watch.observer.observe(target);
}
function drainDashboardPhotos() {
  const watch = root.dashboardPhotoWatch;
  if (!watch || watch.session !== currentDinnerPhotos() || !dashboardPhotosAllowed()) return;
  root.dashboardPhotoInFlight ??= 0;
  for (const target of watch.queued) {
    if (root.dashboardPhotoInFlight >= 3) break;
    watch.queued.delete(target);
    if (watch.running.has(target) || target.querySelector('img[data-photo-kind]')) continue;
    const card = target.closest('[data-action="meal"]');
    const id = card?.dataset.id, meal = state.meals.find(item => item.id === id);
    if (!meal || !hasLiveDinnerPhoto(meal)) continue;
    const restaurant = photoRestaurant(meal), mapsUrl = venueMaps(restaurant, meal);
    const venue = openPhotoView(root.dashboardPhotoViews.get(id), id, restaurant, mapsUrl);
    root.dashboardPhotoViews.set(id, venue);
    if (venue.exhausted) continue;
    watch.running.add(target);
    root.dashboardPhotoInFlight++;
    async function load() {
      try {
        const photo = await requestDinnerPhoto({id}, mapsUrl, restaurant, venue.attempt, venue.skipDevice);
        if (watch !== root.dashboardPhotoWatch || watch.session !== currentDinnerPhotos()) return;
        venue.skipDevice = false;
        const latest = state.meals.find(item => item.id === id);
        if (!latest || photoRestaurant(latest) !== restaurant || venueMaps(restaurant, latest) !== mapsUrl) return;
        if (!photo) { venue.exhausted = true; return; }
        if (!dashboardPhotosAllowed() || !watch.visible.has(target) || target.querySelector('img[data-photo-kind]')) return;
        const row = target !== card;
        target.insertAdjacentHTML(row ? 'beforeend' : 'afterbegin', nextUpPhotoMarkup(photo, false, row));
        card.classList.remove('no-photo');
      } finally {
        watch.running.delete(target);
        root.dashboardPhotoInFlight--;
        drainDashboardPhotos();
      }
    }
    void load();
  }
}
function retryDashboardPhoto(card, attempt, skipDevice) {
  const id = card.dataset.id, watch = root.dashboardPhotoWatch;
  if (!dashboardPhotoObserver()) { prefetchDinnerPhoto(id, attempt, skipDevice); return; }
  const venue = root.dashboardPhotoViews?.get(id);
  if (!venue) return;
  venue.attempt = attempt;
  venue.skipDevice = skipDevice;
  venue.exhausted = attempt > 2;
  const target = card.querySelector('.dash-row-thumb') || card;
  if (!venue.exhausted && watch?.visible.has(target)) {
    watch.queued.add(target);
    drainDashboardPhotos();
  }
}
function prefetchDinnerPhoto(id, attempt = 0, skipDevice = false) {
  if (state.dashboardStale) return;
  const session = currentDinnerPhotos();
  const allowed = () => session === dinnerPhotoSession && session.token === credential &&
    !panel.open && !document.hidden && !navigator.connection?.saveData;
  const mealById = () => state.meals.find(item => item.id === id);
  const meal = mealById();
  if (!meal || !hasLiveDinnerPhoto(meal)) return;
  const name = photoRestaurant(meal);
  const requested = root.nextPhotoView = openPhotoView(root.nextPhotoView, id, name, venueMaps(name, meal));
  requested.attempt = Math.max(requested.attempt, attempt);
  if (skipDevice) requested.skipDevice = true;
  if (requested.attempt > 2) requested.exhausted = true;
  const alreadyQueued = root.queuedNextPhoto?.id === id && root.queuedNextPhoto.session === session;
  if (!allowed() || requested.exhausted || requested.loading || alreadyQueued) return;
  const queued = root.queuedNextPhoto = {id, session};
  const run = async () => {
    if (root.queuedNextPhoto !== queued) return;
    root.queuedNextPhoto = null;
    const meal = mealById();
    if (!allowed() || root.querySelector('.next-up.no-photo')?.dataset.id !== id || !meal || !hasLiveDinnerPhoto(meal)) return;
    const restaurant = photoRestaurant(meal);
    const mapsUrl = venueMaps(restaurant, meal);
    const venue = root.nextPhotoView = openPhotoView(root.nextPhotoView, id, restaurant, mapsUrl);
    if (venue.exhausted || venue.loading) return;
    venue.loading = true;
    const photo = await requestDinnerPhoto({id}, mapsUrl, restaurant, venue.attempt, venue.skipDevice);
    venue.skipDevice = false;
    venue.loading = false;
    if (!photo) venue.exhausted = true;
    if (!photo || !allowed() || root.nextPhotoView !== venue) return;
    const card = root.querySelector('.next-up.no-photo');
    const current = mealById();
    const currentName = current && photoRestaurant(current);
    if (card?.dataset.id !== id || !currentName || !samePhotoVenue(venue, currentName, venueMaps(currentName, current))) return;
    card.insertAdjacentHTML('afterbegin', nextUpPhotoMarkup(photo));
    card.classList.remove('no-photo');
  };
  if (window.requestIdleCallback) window.requestIdleCallback(run);
  else setTimeout(run, 100);
}
function venueMaps(name,meal) {
  const venue=(meal.venues||[]).find(v=>v.name===name);
  const url=new URL(maps(name,photoLocation(meal)));
  if(venue?.placeId) url.searchParams.set('query_place_id',venue.placeId);
  return url.href;
}

function setMealAddress(id, replace = false) {
  const url = new URL(location.href);
  url.hash = id ? 'meal=' + encodeURIComponent(id) : '';
  pendingMealId = id || null;
  if (url.href !== location.href) history[replace ? 'replaceState' : 'pushState'](null, '', url);
}
function zoneName(zone) { return (zone || '').split('/').pop().replaceAll('_', ' '); }
function destinationLabel(meal) { return zoneName(mealZone(meal)) + ' time'; }
function localTimeNote(meal) {
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return meal.selectedTime && meal.timeZone && local !== meal.timeZone
    ? '<small>' + escape(EnkaiTime.format(meal.selectedTime, local)) + ' in your current time zone</small>' : '';
}
const plannerTabs = new Map([
  ['home', 'dashboard'], ['discover', 'discover'], ['circle', 'wishlist'],
  ['settings', 'settings'], ['polls', 'polls']
]);
const savedSegmentKey = 'enkai-saved-segment';
const plannerPageTitle = document.title;

function readPlannerRoute() {
  const query = new URLSearchParams(location.search);
  const legacy = query.get('view');
  const tab = query.get('tab');
  const next = plannerTabs.get(tab === 'saved' ? 'circle' : tab) ||
    ([...plannerTabs.values()].includes(legacy) ? legacy : 'dashboard');
  let segment = next === 'wishlist' ? query.get('seg') : null;
  if (!['places', 'people'].includes(segment)) {
    try { segment = sessionStorage.getItem(savedSegmentKey); } catch {}
  }
  return {view: next, segment: segment === 'people' ? 'people' : 'places'};
}

function writePlannerRoute(replace, clearDetail = false) {
  const url = new URL(location.href);
  const [tab] = [...plannerTabs].find(([, target]) => target === view);
  const title = view === 'wishlist' && !invite ? 'My Circle · ' + plannerPageTitle : plannerPageTitle;
  if (document.title !== title) document.title = title;
  if (!url.searchParams.has('tab')) url.searchParams.delete('view');
  url.searchParams.set('tab', tab);
  if (view === 'wishlist') {
    url.searchParams.set('seg', savedSegment);
    try { sessionStorage.setItem(savedSegmentKey, savedSegment); } catch {}
  } else url.searchParams.delete('seg');
  if (clearDetail && (invite || /^(#invite|#meal)=/.test(url.hash))) url.hash = '';
  if (url.href !== location.href) history[replace ? 'replaceState' : 'pushState'](history.state, '', url);
}

function navigatePlanner(next, segment = savedSegment) {
  if (next === view && segment === savedSegment && !panel.open && !invite && !pendingMealId) {
    window.scrollTo(0, 0);
    return;
  }
  persistOpenDraft();
  if (panel.open) panel.close();
  activeMeal = null;
  view = next;
  savedSegment = segment;
  writePlannerRoute(false, true);
  invite=null;invitationPreview=null;inviteError='';pendingMealId=null;
  render();
  if (credential && view === 'wishlist' && savedSegment === 'places') loadAccountPlaceLists();
  window.scrollTo(0, 0);
  refreshCalendars();
}
function readPlanDraft() {
  try { return JSON.parse(sessionStorage.getItem(planDraftKey)); } catch { return null; }
}
function persistOpenDraft() {
  let form = panel.querySelector('[data-form=new]');
  if (!form && restaurantReturn?.input) form = restaurantReturn.input.form;
  if (form) {
    try { sessionStorage.setItem(planDraftKey, JSON.stringify({flow:form.dataset.flow, step:wizardStep,
      values:Array.from(new FormData(form).entries()), times:form.querySelectorAll('[name=time]').length,
      manualTimeZone:form.querySelector('[name=timeZone]')?.dataset.manual === 'true'})); } catch {}
  }
  const response = panel.querySelector('[data-form=respond]');
  if (response && activeMeal) {
    try { sessionStorage.setItem(responseDraftKey, JSON.stringify({id:activeMeal.id, values:Array.from(new FormData(response).entries())})); } catch {}
  }
}
function restoreResponseDraft(meal) {
  let draft;
  try { draft = JSON.parse(sessionStorage.getItem(responseDraftKey)); } catch {}
  if (draft?.id !== meal.id) return;
  const form = panel.querySelector('[data-form=respond]');
  if (!form) return;
  form.dataset.edited = 'true';
  for (const input of form.querySelectorAll('input')) {
    input.checked = draft.values.some(([name,value]) => name === input.name && value === input.value);
  }
}
let pinnedActionObserver;
function syncPinnedActionLayout() {
  pinnedActionObserver?.disconnect();
  // A modal owns the viewport. Its form replaces the landing or dinner action.
  const action=(panel.open?panel:root).querySelector('.pinned-action');
  if(!action)return;
  const measure=()=>{
    document.documentElement.style.setProperty('--pinned-action-height',Math.ceil(action.getBoundingClientRect().height)+'px');
  };
  measure();
  if(window.ResizeObserver){
    pinnedActionObserver=new ResizeObserver(measure);
    pinnedActionObserver.observe(action);
  }
}
function invitationLanding(checkingSignIn = false) {
  const info = invitationPreview;
  const appLink = credential ? '' : betaInviteLink(globalThis.EnkaiInvites?.compactCode?.(invite));
  if (inviteError) return '<section class="card stack"><h2>Invitation unavailable</h2><p>' + escape(inviteError) +
    '</p><button data-action="retry-invite">Try again</button>' + appLink + '</section>';
  if (!info) return '<section class="card" role="status">Opening your invitation…' + appLink + '</section>';
  const removedNote = '<p>The host has removed the app.</p>';
  const host = info.hostRemoved ? '' : socialPersonLabel(info.hostName,null,{inviteCode:credential ? invite : undefined,preserveLabel:true});
  const name = mealLabel(info).toLowerCase();
  if (info.cancelled) return '<section class="invite-summary is-cancelled card stack"><h2>This '+name+' was cancelled</h2><p>' +
    escape(planDisplayTitle(info)) + '</p>' + dinnerPhotoMarkup(info) + (info.hostRemoved ? removedNote : '<p>'+host+' cancelled this '+name+'.</p>')+appLink+dinnerReportButton(info,true)+'</section>';
  return '<section class="invite-summary card stack">' + (info.hostRemoved ? removedNote : '<p class="eyebrow">An invitation from '+host+'</p>') +
    '<h2>' + escape(planDisplayTitle(info)) + '</h2>' + dinnerPhotoMarkup(info) + '<p>' + escape(info.restaurant || 'Let’s choose a restaurant together') +
    '</p><p>' + escape(info.location) + '</p><p>' +
    (credential?'Join to see the details.':'Sign in with Google or Microsoft to join.') +
    (info.hostRemoved?'':' Your host sees your name; nobody sees your calendar.') +
    '</p><small>Anyone with this invitation can join. Other guests and your host never see your availability. Enkai processes it to find a time and deletes it after the '+name+'.</small>'+appLink+dinnerReportButton(info,true)+
    '<div class="invite-response-action pinned-action">'+(info.hostRemoved?'':'<p>By joining, you and '+escape(info.hostName)+' become connections. Either of you can remove this any time.</p>')+'<button type="button" class="primary" data-action="'+(credential?'social-join':'choose-signin')+'"'+(checkingSignIn?' disabled':'')+'>'+(checkingSignIn?'Checking your sign-in…':credential?'Join':'Sign in to join')+'</button></div></section>';
}
function betaInviteLink(code) {
  if (!/^[A-Za-z0-9_-]{22}$/.test(code) || window.Capacitor?.isNativePlatform?.()) return '';
  const { userAgent, maxTouchPoints } = navigator;
  const ios = /iPad|iPhone|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
  if (!ios || !/Version\/[\d.]+.*Safari\//.test(userAgent) || /CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|OPR\//.test(userAgent)) return '';
  return '<p><small><a href="enkai://invite?code=' + code + '">Have Enkai Beta? Open in the app</a></small></p>';
}
function pastedInviteCode(value) {
  let code = String(value || '').trim();
  if (socialId(code)) return code;
  try {
    const url = new URL(code);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    code = new URLSearchParams(url.hash.slice(1)).get('invite');
    if (socialId(code)) return code;
    // Also accept the compact links produced by Enkai's existing Share action.
    code = url.searchParams.get('code') || Array.from(url.searchParams.keys()).find(key => /^[A-Za-z0-9_-]{22}$/.test(key));
  } catch { /* A bare code can also be a compact invitation code. */ }
  if (!/^[A-Za-z0-9_-]{22}$/.test(code || '')) return null;
  try {
    const hex = Array.from(atob(code.replaceAll('-', '+').replaceAll('_', '/') + '=='),
      byte => byte.charCodeAt(0).toString(16).padStart(2, '0')).join('');
    const decoded = [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
    return socialId(decoded) ? decoded : null;
  } catch { return null; }
}
function openInviteForm() {
  show('Open an invitation', '<form class="stack" data-form="open-invite" novalidate><label>Invitation link or code<input name="invitation" maxlength="2048" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="invite-input-error"></label><p id="invite-input-error" role="status"></p><button type="submit" class="primary">Open it</button></form>');
}
function submitInviteForm(form) {
  const input = form.querySelector('[name=invitation]');
  const code = pastedInviteCode(input.value);
  const error = form.querySelector('#invite-input-error');
  if (!code) {
    error.textContent = 'Enter a full invitation link or invite code.';
    input.setAttribute('aria-invalid', 'true');
    input.focus();
    return;
  }
  error.textContent = '';
  input.removeAttribute('aria-invalid');
  openInvitation(code);
}
async function loadInvitation() {
  const opening=invite;
  const session=credential;
  inviteError = '';
  render();
  try {
    const result=await api('preview', {invite:opening});
    if(invite!==opening || credential!==session)return;
    invitationPreview={...result, invite:opening};
  }
  catch {if(invite!==opening || credential!==session)return;inviteError='This invite is unavailable.';}
  render();
}
async function openInvitation(code) {
  if(!socialId(code))return;
  persistOpenDraft();
  if(panel.open)panel.close();
  invite=code;invitationPreview=null;inviteError='';pendingMealId=null;activeMeal=null;
  const url=new URL(location.href);url.hash='invite='+encodeURIComponent(code);
  if(url.href!==location.href)history.pushState(null,'',url);
  render();
  if(credential) {
    try {
      // Read existing membership only. Navigation must never enroll a visitor.
      const member=await socialRequest('invitation-member',{invite:code});
      if(invite!==code)return;
      if(member.id) {
        if(!state.meals.some(meal=>meal.id===member.id))await refresh();
        if(invite!==code)return;
        const meal=state.meals.find(meal=>meal.id===member.id);
        if(meal){invite=null;mealDetails(meal);render();return;}
      }
    } catch {if(invite!==code)return;}
  }
  if(invite===code)await loadInvitation();
}
async function joinInvitation(button) {
  if(!credential||!invite||!invitationPreview||requestInFlight)return;
  requestInFlight=true;button.disabled=true;
  const code=invite, {hostName:host, hostRemoved}=invitationPreview;
  let savedId;
  try {
    const result=await socialRequest('join',hostRemoved ? {invite:code} : {invite:code,connect:1});
    savedId=result.id;
    connectionReceipt=!hostRemoved && result.connected===true?{id:result.id,host}:null;
    socialData.loaded=false;
    invite=null;invitationPreview=null;
    setMealAddress(result.id,true);
    await refresh();
    mealDetails(state.meals.find(meal=>meal.id===result.id));
    loadSocialInvitations();
  } catch(error) {
    if(error.message==='session_changed')return;
    if(savedId)show('Joined — reconnect to continue','<p>You joined this date. Please reopen it to continue.</p><button data-action="reload-dinner" data-id="'+escape(savedId)+'">Open date</button>');
    else if(invite===code){inviteError='This invite is unavailable.';render();}
  } finally {requestInFlight=false;button.disabled=false;}
}
function discoverView() {
  return '<div class="discover-intro"><p>Find somewhere worth getting together.</p></div><div class="discovery-grid">' +
    '<button class="discovery-card" data-guide="michelin"><img src="assets/tuju-course.jpg" alt="" loading="lazy"><span><strong>Michelin</strong><small>Exceptional tables in São Paulo and Ontario</small></span></button>' +
    '<button class="discovery-card" data-guide="good"><img src="assets/evvai-room.jpeg" alt="" loading="lazy"><span><strong>Good Eats</strong><small>Local favourites, views and memorable evenings</small></span></button></div>';
}
function noneChoice(key) {
  // Legacy empty arrays can predate this poll dimension. Only an explicit choice
  // in this form (or its restored draft) selects none; never infer it from [] alone.
  return '<label class="option none-option"><input type="checkbox" name="none-'+key+'" value="none" data-poll-dimension="'+key+'" data-none="true"><span>None of these work</span></label><p class="poll-error" data-poll-error="'+key+'" role="alert"></p>';
}
function validatePollResponse(form, meal) {
  let valid=true;
  for(const key of ['times','restaurants']) {
    const open=key==='times'?!meal.selectedTime&&meal.times.length:!meal.restaurant&&meal.restaurants.length;
    if(!open)continue;
    const selected=form.querySelector('[name="'+key+'"]:checked, [name="none-'+key+'"]:checked');
    const error=form.querySelector('[data-poll-error="'+key+'"]');
    if(error)error.textContent=selected?'':'Pick at least one option, or choose None of these work.';
    if(!selected){if(valid)form.querySelector('[data-poll-dimension="'+key+'"]')?.focus();valid=false;}
  }
  return valid;
}
function responseForm(meal) {
  if(meal.cancelled)return '';
  const vote = meal.myVote || {times:[],restaurants:[]};
  const timesOpen = !meal.selectedTime && meal.times.length;
  const restaurantsOpen = !meal.restaurant && meal.restaurants.length;
  if(!finalPlan(meal)&&!timesOpen&&!restaurantsOpen)return '<p>RSVP opens once the date and restaurant are set.</p>';
  const rsvp = !meal.organizer && finalPlan(meal) ? '<fieldset class="rsvp-options"><legend>Will you be joining?</legend>' +
    Object.entries(attendanceLabels).map(([value,label])=>'<label class="option"><input type="radio" name="attendance" value="' + value +
      '" ' + (vote.attendance === value ? 'checked' : '') + ' required><span>' + label + '</span></label>').join('') + '</fieldset>' : '';
  return '<form class="stack response-form '+(!meal.organizer?'guest-response':'')+'" data-form="respond" data-version="'+escape(meal.version)+'">' +
    (meal.organizer?'<h3>Your availability</h3>':'')+
    (!finalPlan(meal) ? '<p class="muted">Select all the options that work for you. Other guests and your host never see your availability. Enkai processes it to find a time and deletes it after you meet. Restaurant totals are anonymous. RSVP opens once the date and restaurant are set.</p>' : '') +
    (finalPlan(meal)&&meal.myVote?.needsReconfirmation?'<p class="calendar-warning">The plan changed. Please confirm your attendance again.</p>':'')+
    (timesOpen ? '<fieldset class="poll-options"><legend>When works? · ' + escape(destinationLabel(meal)) + '</legend>' +
      calendarPollChoices(meal,vote) + noneChoice('times') + '</fieldset>' : '') +
    (restaurantsOpen ? '<fieldset class="poll-options"><legend>Where would you go?</legend>' + meal.restaurants.map(r=>'<div class="venue-option"><label class="option"><input type="checkbox" name="restaurants" data-poll-dimension="restaurants" value="' +
      escape(r) + '" ' + (vote.restaurants.includes(r) ? 'checked' : '') + '><span>' + escape(r) + '</span></label><a href="' +
      escape(venueMaps(r,meal)) + '" target="_blank" rel="noopener">Reviews & location ↗</a></div>').join('') + noneChoice('restaurants') +
      (!meal.organizer && !meal.suggested ? '<button type="button" data-action="suggest-restaurant">Suggest one restaurant</button>' : '') + '</fieldset>' : '') +
    (rsvp?'<details class="rsvp-privacy"><summary aria-expanded="false">RSVP privacy</summary><p>Choosing Going shares your name with the other participants. Maybe and Can’t make it are not shown to other participants in Enkai.</p>'+
      (meal.hostRemoved?'':'<p>Confirming Going accepts the invitation in your connected calendar. Maybe or Can’t make it updates your calendar response too. Without a connection, accept the email invitation yourself.</p>')+'</details>':'')+
    '<div'+(!meal.organizer?' class="sticky-actions pinned-action"':'')+'>'+rsvp+'<button'+(!meal.organizer?' class="primary"':'')+' type="submit">'+(rsvp?'Save RSVP':'Save availability')+'</button></div></form>';
}
function receiptView(meal, showEdit = true) {
  const vote = meal.myVote || {times:[],restaurants:[]};
  return '<section class="response-receipt card stack" role="status"><h3>'+(finalPlan(meal)?'RSVP saved':'Availability saved')+'</h3>' +
    (finalPlan(meal)&&vote.attendance ? '<p>' + escape(attendanceLabels[vote.attendance]) + '</p>' : '') +
    (!meal.selectedTime && meal.times.length ? '<p><strong>Your times</strong><br>' + escape(vote.times.map(t=>mealDateTime(t,meal)).join(' · ') || 'None of these times work') + '</p>' : '') +
    (!meal.restaurant && meal.restaurants.length ? '<p><strong>Your restaurants</strong><br>' + escape(vote.restaurants.join(' · ') || 'None of these restaurants work') + '</p>' : '') +
    '<p>Other guests and your host never see your availability. Enkai processes it to find a time and deletes it after the '+mealLabel(meal).toLowerCase()+'. Only Going is shown to other guests. You can change your response later.</p>'+(showEdit?'<button data-action="edit-response">Change my response</button>':'')+'<button data-view="dashboard">Back to home</button>'+
    (!meal.organizer?'<div class="invite-next-evening stack"><p>Have another get-together in mind?</p><button type="button" data-action="new">Set up a date</button><small>Your response above is saved. Start a separate plan and invite your people.</small></div>':'')+'</section>';
}

function wizardGuests(wish) {
  return '<label>Name your plan<input name="title" maxlength="100" required value="' + escape(wish?.name ? ('Date at ' + wish.name).slice(0,100) : 'Date with friends') + '"></label>' +
    socialPickerSlot()+'<fieldset class="stack"><legend>Names on this device and manual guests</legend><small>Optional planning list only. No messages are sent and names are not linked to accounts. Share the invitation link after creating the plan.</small>' +
    (state.people.length ? choices(state.people,'contacts',wish?.interested || [],escape) : '') +
    '<label>More guests<input name="guests" maxlength="500" placeholder="Names separated by commas" value="'+escape(wish?.interested?.filter(p=>!state.people.includes(p)).join(', '))+'"></label><label class="option"><input type="checkbox" name="saveContacts"><span>Save these names on this device</span></label></fieldset>';
}
function openPlan(wish, flow = 'restaurant', resume = false, connectionId = '') {
  activeWish = wish || null;
  activeMeal = null;
  const draft = resume ? readPlanDraft() : null;
  if (draft) flow = draft.flow;
  wizardStep = draft ? draft.step : 0;
  const preferences=planningPreferences();
  const planLocation=wish?.location || preferences.areas[0] || '';
  const destination = '<label>Where are you getting together?<input name="location" list="planning-areas" maxlength="120" required placeholder="City or neighbourhood" value="' + escape(planLocation) + '"></label>' +
    '<datalist id="planning-areas">' + preferences.areas.map(area=>'<option value="'+escape(area)+'"></option>').join('') + '</datalist>' +
    timeZoneSelector(EnkaiTime.guessZone(planLocation) || (!planLocation ? Intl.DateTimeFormat().resolvedOptions().timeZone : ''));
  const times = '<div class="stack"><label>Time preferences for this date<input name="defaultTimePreferences" maxlength="200" value="'+escape(preferences.timePreferences||'')+'"></label>' + (flow === 'restaurant' ? '<label>Choose a time<select name="dateMode"><option value="fixed">I’ll set the time</option><option value="poll">Let guests choose</option></select></label>' : '<input type="hidden" name="dateMode" value="'+(flow==='undecided'?'poll':'fixed')+'">') + wizardFilterMarkup() +
    '<div class="stack" id="time-options">' + timeInput().repeat(draft?.times || (flow === 'undecided' ? 2 : 1)) + '</div>' +
    '<button type="button" data-action="add-time" ' + (flow === 'undecided' ? '' : 'hidden') + '>Add another time</button>' +
    '<label>How long?<select name="duration">' + durations.map(m=>'<option value="' + m + '" ' + (m===preferences.duration?'selected':'') + '>' + durationLabel(m) + '</option>').join('') + '</select></label></div>';
  const places = wish?.places || (wish ? [wish] : []);
  const restaurantNames = places.map(place => place.name).join('\n');
  const steps = flow === 'restaurant'
    ? [{name:'Where',html:destination + restaurantPicker(wish?.name,true)}, {name:'When',html:times}, {name:'Who',html:wizardGuests(wish)}]
    : [{name:'Where & when',html:destination + times},
      ...(flow === 'date' ? [{name:'Place',html:restaurantPicker(restaurantNames) + '<p class="muted">You can leave the restaurant open and choose it later.</p>'}] : []),
      {name:'Who',html:wizardGuests(wish)}];
  steps.push({name:'Review',html:'<div data-plan-summary class="stack"></div><p class="muted">This creates a plan and invitation link. Restaurant reservations are a separate step.</p><label class="option"><input type="checkbox" name="calendarEnabled" checked><span>Send calendar invitations when the date and restaurant are final</span></label><small>Invitations go to signed-in guests from your connected calendar. Connect it in Settings if you haven’t already.</small>'});
  show('Set up a date', '<form class="stack wizard" data-form="new" data-flow="' + flow + '" novalidate><p class="eyebrow" data-step-progress></p>' +
    steps.map((step,i)=>'<section class="stack wizard-step" data-step="' + i + '" data-step-name="' + step.name + '"><h3>' + step.name + '</h3>' + step.html + '</section>').join('') +
    '<div class="sticky-actions"><button type="button" data-action="plan-back">Back</button><button type="button" class="primary" data-action="plan-next">Continue</button><button type="submit" class="primary" data-create-plan hidden>Set up a date</button></div></form>');
  const form = panel.querySelector('[data-form=new]');
  const venueInput = form.querySelector('[name=venues]');
  if (places.length && venueInput && !draft) venueInput.value = JSON.stringify(places.filter(place => place.placeId).map(({name, placeId}) => ({name, placeId})));
  if (draft) {
    const seen = {};
    for (const field of form.querySelectorAll('input,select,textarea')) {
      const entries = draft.values.filter(([name])=>name===field.name).map(([,value])=>value);
      if (['checkbox','radio'].includes(field.type)) field.checked = entries.includes(field.value);
      else if (entries.length) {const i=seen[field.name] || 0; field.value=entries[i] ?? ''; seen[field.name]=i+1;}
    }
    form.querySelector('[data-action=add-time]').hidden = flow !== 'undecided' && form.elements.dateMode?.value !== 'poll';
    if(draft.manualTimeZone)form.querySelector('[name=timeZone]').dataset.manual='true';
  }
  updateTimeInputs(form);
  syncDurationChips(form);
  updateSelectedRestaurants();
  mountSocialPicker(form.querySelector('[data-social-picker]'), connectionId ? [connectionId] : [], true, [], draft || connectionId ? '' : preferences.group);
  renderWizard();
}
function renderWizard() {
  const form = panel.querySelector('.wizard');
  if (!form) return;
  const steps = Array.from(form.querySelectorAll('[data-step]'));
  wizardStep = Math.min(wizardStep, steps.length-1);
  steps.forEach((step,i)=>{step.hidden=i!==wizardStep;});
  const last = wizardStep === steps.length-1;
  form.querySelector('[data-step-progress]').innerHTML=steps.map((step,i)=>'<span '+(i===wizardStep?'aria-current="step"':'')+'>'+escape(step.dataset.stepName)+'</span>').join('<span aria-hidden="true"> · </span>');
  form.querySelector('[data-action=plan-next]').hidden=last;
  form.querySelector('[data-create-plan]').hidden=!last;
  const titleField = form.querySelector('[name=title]');
  if (last || (titleField && steps[wizardStep].dataset.stepName === 'Who')) {
    const data=new FormData(form), zone=data.get('timeZone');
    const instants=Array.from(form.querySelectorAll('[name=time]')).filter(i=>i.value).map(i=>readDestinationTime(i,zone));
    const original = data.get('title');
    const selectedTime = data.get('dateMode') === 'poll' ? null : instants[0];
    const restaurants = String(data.get('restaurants') || '').split('\n');
    const title = original && EnkaiMealName.planTitle({title:original, restaurants, selectedTime}, zone);
    if (titleField && original) {
      // Show stock titles in the chosen meal's wording. Keep the original value in drafts
      // and submissions so rescheduling can project it again. An edited title goes through.
      titleField.value = title;
      form.onformdata = title === original ? null : event => {
        if (event.formData.get('title') === title) event.formData.set('title', original);
      };
    }
    if (last) {
      const dates = instants.map(instant=>EnkaiTime.format(instant,zone));
      form.querySelector('[data-plan-summary]').innerHTML='<h3>'+escape(title)+'</h3><p>'+escape(data.get('location'))+'</p><p>'+escape(data.get('restaurants') || 'Choose the restaurant together later')+
        '</p><p>'+escape(dates.join(' · '))+'</p><small>'+escape(zoneName(zone))+' time · '+durationLabel(Number(data.get('duration')))+'</small><p>Invited in Enkai: '+escape(planTargetNames(form).join(', ')||'No connections selected')+'</p><p>Planned guests: '+escape([...data.getAll('contacts'),data.get('guests')].filter(Boolean).join(', ') || 'Share your link with anyone you’d like to invite')+'</p>';
    }
  }
  panel.scrollTop=0;
  persistOpenDraft();
}
function validatePlanStep() {
  const form=panel.querySelector('.wizard'), section=form.querySelector('[data-step]:not([hidden])');
  for(const field of section.querySelectorAll('input[required],select[required]')) {
    if(!field.checkValidity()) { const details=field.closest('details');if(details)details.open=true;field.reportValidity(); return false; }
  }
  const data=new FormData(form), flow=form.dataset.flow;
  try {
    if(section.querySelector('[name=time]')) {
      if(!EnkaiTime.validZone(data.get('timeZone'))) throw Error('Choose the destination city and time zone first.');
      const times=Array.from(form.querySelectorAll('[name=time]')).filter(i=>i.value).map(i=>readDestinationTime(i,data.get('timeZone')));
      const poll=flow==='undecided'||data.get('dateMode')==='poll';
      if(poll ? new Set(times).size<2 || times.length>8 : times.length!==1) throw Error(poll?'Choose two to eight different times.':'Choose a date and time.');
      if(times.some(t=>Date.parse(t)<=Date.now())) throw Error('Choose a future date and time.');
    }
    if(section.querySelector('[name=restaurants]')) {
      const choices=String(data.get('restaurants')||'').split('\n').map(s=>s.trim()).filter(Boolean);
      if(flow==='restaurant' && choices.length!==1) throw Error('Choose one restaurant to continue.');
      if(choices.length>5) throw Error('Choose up to five restaurants.');
    }
    return true;
  } catch(error) {message(error.message);return false;}
}
