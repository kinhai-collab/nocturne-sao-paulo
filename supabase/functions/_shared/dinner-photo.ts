import {guidePhotoId} from './guide-photo.ts';
import {placeDetails, placeMedia, selectedPlaceId, suitablePhotos, validPhotoResource, validPlaceId} from './place-photo.ts';
import {officialWebsitePhoto} from './website-photo.ts';

interface Plan { id: string; version: number; details: any }
type Ballot = { restaurants: string[] | null };
const utcDay = () => new Date().toISOString().slice(0, 10);

function normalizeName(name: string) {
  return name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/&/g, ' and ')
    .replace(/['’.]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^the\s+/, '');
}

export function matchesRestaurantName(first: unknown, second: unknown) {
  if (typeof first !== 'string' || typeof second !== 'string') return false;
  const a = normalizeName(first), b = normalizeName(second);
  const base = (name: string) => normalizeName(name.replace(/(?:\s+[-–—]\s+[^()]+|\s*\([^()]+\))\s*$/u, ''));
  // If both names specify different branches, neither full name equals the other's base.
  return Boolean(a && b && (a === b || a === base(second) || b === base(first)));
}

function winningOption(options: string[], countFor: (name: string) => number) {
  let leader = '', highest = -1;
  for (const name of options) {
    const count = countFor(name);
    if (count > highest) { highest = count; leader = name; }
  }
  return leader;
}

export function photoRestaurant(details: any, members: Ballot[] = []): string {
  return details.restaurant || winningOption(details.restaurants || [], name =>
    members.reduce((sum, row) => sum + Number(Array.isArray(row.restaurants) && row.restaurants.includes(name)), 0));
}

function photoCity(details: any): string {
  const location = details.location?.trim();
  if (location) return location;
  const zone = String(details.timeZone || '');
  return zone.includes('/') && !zone.startsWith('Etc/') ? zone.split('/').pop()!.replace(/_/g, ' ') : '';
}

export function dinnerGuideId(name: string, details: any) {
  return name ? guidePhotoId(name, photoCity(details)) : undefined;
}

export function needsDinnerPhoto(details: any, name: string) {
  return Boolean(name) && !dinnerGuideId(name, details);
}

// Guests and cancelled plans do not receive tallies. Read only restaurant ballots
// for already-authorized plans and project only the winning option's name.
export async function addPhotoRestaurants(db: any, meals: any[]) {
  const undecided = [];
  for (const meal of meals) {
    meal.photoRestaurant = photoRestaurant(meal);
    if (meal.restaurant || !(meal.restaurants?.length > 1)) continue;
    // The list RPC already tallies every option for active hosts.
    if (meal.restaurantTallies?.length === meal.restaurants.length) {
      const tallies = new Map<string, number>(meal.restaurantTallies.map((r: any) => [r.value, r.count]));
      meal.photoRestaurant = winningOption(meal.restaurants, name => tallies.get(name) || 0);
    } else {
      undecided.push(meal);
    }
  }
  for (let start = 0; start < undecided.length; start += 100) {
    const group = undecided.slice(start, start + 100);
    const ids = group.map(meal => meal.id);
    const ballots = new Map<string, Ballot[]>();
    for (let offset = 0; ; offset += 1000) {
      const {data, error} = await db.from('meal_plan_members').select('meal_id,restaurants:response->restaurants')
        .in('meal_id', ids).order('meal_id').order('account').range(offset, offset + 999);
      if (error) throw error;
      for (const row of data) {
        if (!ballots.has(row.meal_id)) ballots.set(row.meal_id, []);
        ballots.get(row.meal_id)!.push(row);
      }
      if (data.length < 1000) break;
    }
    for (const meal of group) meal.photoRestaurant = photoRestaurant(meal, ballots.get(meal.id));
  }
}

export async function planPhotoRestaurant(db: any, plan: Plan): Promise<string> {
  if (plan.details.restaurant || !(plan.details.restaurants?.length > 1)) return photoRestaurant(plan.details);
  const meal = {id: plan.id, restaurants: plan.details.restaurants, photoRestaurant: ''};
  await addPhotoRestaurants(db, [meal]);
  return meal.photoRestaurant;
}

// Retain this worker's misses until midnight even if a concurrent save won the
// CAS. The plan's private day/name list also survives worker restarts.
let missDay = '';
const recentMisses = new Set<string>();
function missKey(plan: Plan, name: string) {
  const day = utcDay();
  if (day !== missDay) { recentMisses.clear(); missDay = day; }
  return JSON.stringify([plan.id, name]);
}
function missedToday(plan: Plan, name: string) {
  const key = missKey(plan, name);
  const misses = plan.details.photoLookupMisses;
  return recentMisses.has(key) || (misses?.day === missDay && Array.isArray(misses.names) && misses.names.includes(name));
}

// PostgreSQL's xmin identifies the snapshot whose options we checked. It also
// changes on lazy saves and scheduling-data purges that keep the public version.
async function savePhotoDetails(db: any, plan: Plan, name: string, foundId?: string) {
  if (!Number.isSafeInteger(plan.version) || !plan.details.restaurants?.includes(name)) return;
  try {
    const {data, error} = await db.from('meal_plans').select('id,version,xmin,details')
      .eq('id', plan.id).eq('version', plan.version).maybeSingle();
    if (error || !data || !/^\d+$/.test(data.xmin) || !data.details.restaurants?.includes(name) ||
        selectedPlaceId(data.details, name)) return;
    const details = {...data.details};
    if (foundId) {
      const venues = Array.isArray(details.venues) ? details.venues : [];
      const retained = venues.filter((v: any) => v?.name !== name && details.restaurants.includes(v?.name) && validPlaceId(v?.placeId));
      if (retained.length >= 30) return;
      details.venues = [...retained, {name, placeId: foundId}];
    } else {
      const day = utcDay(), previous = details.photoLookupMisses;
      const names: string[] = previous?.day === day && Array.isArray(previous.names) ? previous.names : [];
      details.photoLookupMisses = {day, names: [...new Set([...names, name])]};
    }
    await db.from('meal_plans').update({details})
      .eq('id', plan.id).eq('version', plan.version).eq('xmin', data.xmin);
  } catch { /* A concurrent edit or unavailable store must not affect the photo. */ }
}

export async function savePlaceId(db: any, plan: Plan, name: string, placeId: unknown) {
  if (!validPlaceId(placeId) || selectedPlaceId(plan.details, name)) return;
  await savePhotoDetails(db, plan, name, placeId);
}

async function lookupPlace(db: any, plan: Plan, name: string, key: string, request: typeof fetch) {
  const {data, error} = await db.rpc('meal_reserve_places_search');
  if (error || data !== true) return null;
  const response = await request('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST', headers: {'Content-Type':'application/json', 'X-Goog-Api-Key':key, 'X-Goog-FieldMask':'places.id'},
    body: JSON.stringify({textQuery: [name, photoCity(plan.details)].filter(Boolean).join(' '), includedType:'restaurant', pageSize:1}),
    signal: AbortSignal.timeout(6000), cache:'no-store',
  });
  if (!response.ok) return null;
  const id = (await response.json()).places?.[0]?.id;
  if (validPlaceId(id)) {
    const place = await placeDetails(id, key, request);
    if (matchesRestaurantName(name, place.displayName?.text)) {
      await savePlaceId(db, plan, name, id);
      return {id, place};
    }
  }
  recentMisses.add(missKey(plan, name));
  await savePhotoDetails(db, plan, name);
  return null;
}

// A create and its first detail view can overlap on the same worker. Share only
// their in-flight lookup. Successful IDs and daily misses live on the plan.
const lookingUp = new Map<string, ReturnType<typeof lookupPlace>>();
async function findPlace(db: any, plan: Plan, name: string, key: string, request: typeof fetch) {
  const id = selectedPlaceId(plan.details, name);
  if (id) return {id, place: await placeDetails(id, key, request)};
  const lookupKey = JSON.stringify([plan.id, plan.version, name]);
  let pending = lookingUp.get(lookupKey);
  if (!pending) {
    pending = lookupPlace(db, plan, name, key, request).finally(() => lookingUp.delete(lookupKey));
    lookingUp.set(lookupKey, pending);
  }
  return await pending;
}

async function reservePhoto(db: any, id: string) {
  // This RPC reserves the monthly meal_reserve_photo allowance atomically too.
  const {data, error} = await db.rpc('meal_reserve_invitation_photo', {plan_id: id});
  return !error && data === true;
}

export async function resolveDinnerPhoto(db: any, plan: Plan, key: string | undefined, attempt = 0,
  request: typeof fetch = fetch, website = officialWebsitePhoto) {
  const name = await planPhotoRestaurant(db, plan);
  const empty = {photo: null, photoRestaurant: name};
  if (!key || !Number.isInteger(attempt) || attempt < 0 || attempt > 2 || !needsDinnerPhoto(plan.details, name) ||
      (!selectedPlaceId(plan.details, name) && missedToday(plan, name))) return empty;
  try {
    if (!await reservePhoto(db, plan.id)) return empty;
    const match = await findPlace(db, plan, name, key, request);
    if (!match) return empty;
    const {id, place} = match;
    const site = typeof place.websiteUri === 'string' && /^https?:\/\//i.test(place.websiteUri) && place.websiteUri;
    const seen = new Set<string>();
    const photos = suitablePhotos(place).filter(p => {
      if (!validPhotoResource(p.name, id) || seen.has(p.name)) return false;
      seen.add(p.name);
      return true;
    }).slice(0, site ? 2 : 3);
    for (let index = attempt; index < photos.length; index++) {
      if (index !== attempt && !await reservePhoto(db, plan.id)) return empty;
      try {
        const result = await placeMedia(id, place, photos[index], key, request);
        return {...result, photoRestaurant: name, attempt: index};
      } catch { /* Try the next candidate under the same three-attempt budget. */ }
    }
    if (site && attempt <= photos.length) {
      const result = await website(site);
      return {...result, photoRestaurant: name, attempt: photos.length};
    }
  } catch { /* Limits and provider failures leave the normal fallback visible. */ }
  return empty;
}

export async function warmDinnerPlaceIds(db: any, planId: string, key: string | undefined, request: typeof fetch = fetch) {
  if (!key) return;
  const read = async () => {
    const {data, error} = await db.from('meal_plans').select('id,version,details').eq('id', planId).maybeSingle();
    return error ? null : data as Plan | null;
  };
  let plan = await read();
  if (!plan) return;
  const version = plan.version;
  const names = [...new Set<string>([plan.details.restaurant, ...(plan.details.restaurants || [])].filter(Boolean))];
  for (const name of names) {
    if (!plan || plan.version !== version) return;
    if (!plan.details.restaurants?.includes(name) || selectedPlaceId(plan.details, name) ||
        !needsDinnerPhoto(plan.details, name) || missedToday(plan, name)) continue;
    if (!await reservePhoto(db, plan.id)) return;
    try { await findPlace(db, plan, name, key, request); } catch { /* Continue with remaining options. */ }
    // The previous lookup may have appended a venue or a daily miss without
    // changing version. Build each subsequent CAS from the latest stored details.
    if (name !== names[names.length - 1]) plan = await read();
  }
}
