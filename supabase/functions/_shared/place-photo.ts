import {officialWebsitePhoto} from './website-photo.ts';

// Photo resource names and URLs are resolved on demand. Only Place IDs are persisted.
export function validPlaceId(id: unknown): id is string {
  return typeof id === 'string' && /^[\w-]{1,255}$/.test(id);
}

export function selectedPlaceId(details: any, name = details?.restaurant): string | null {
  if (!name || !Array.isArray(details?.venues)) return null;
  return details.venues.find((v: any) => v?.name === name && validPlaceId(v.placeId))?.placeId ?? null;
}

function googleLink(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value.startsWith('//') ? 'https:' + value : value);
    if (url.protocol === 'https:' && (url.hostname === 'google.com' || url.hostname.endsWith('.google.com'))) return url.href;
  } catch { /* Ignore untrusted links in provider data. */ }
}

export async function placeDetails(placeId: string, key: string, request: typeof fetch,
  fields: 'photos' | 'photos,displayName' | 'websiteUri' = 'photos') {
  if (!validPlaceId(placeId)) throw Error('Invalid place.');
  const details = await request('https://places.googleapis.com/v1/places/' + placeId, {
    headers: {'X-Goog-Api-Key':key, 'X-Goog-FieldMask':fields},
    signal:AbortSignal.timeout(6000), cache:'no-store',
  });
  if (!details.ok) throw Error('Photo unavailable.');
  return await details.json();
}

export function suitablePhotos(place: any): any[] {
  const score = (p: any) => p.widthPx && p.heightPx ? (p.widthPx/p.heightPx >= 1.2 && p.widthPx/p.heightPx <= 2.3 ? 2 : 1) : 0;
  return (Array.isArray(place.photos) ? place.photos : [])
    .filter((p: any) => p && !(p.widthPx > 0 && p.widthPx < 400) && !(p.heightPx > 0 && p.heightPx < 240) &&
      !(p.widthPx && p.heightPx && (p.widthPx/p.heightPx > 3.5 || p.widthPx/p.heightPx < 0.4)))
    .sort((a: any, b: any) => score(b) - score(a));
}

export function validPhotoResource(name: unknown, placeId: string) {
  return typeof name === 'string' && name.length <= 2000 && name.startsWith('places/' + placeId + '/photos/') &&
    /^places\/[\w-]+\/photos\/[\w-]+$/.test(name);
}

export async function placeMedia(placeId: string, place: any, photo: any, key: string, request: typeof fetch, maxWidthPx = 800) {
  if (!validPhotoResource(photo.name, placeId)) throw Error('Photo unavailable.');
  const media = new URL('https://places.googleapis.com/v1/' + photo.name + '/media');
  media.searchParams.set('maxWidthPx',String([480,800].includes(maxWidthPx)?maxWidthPx:800));
  media.searchParams.set('skipHttpRedirect','true');
  const response = await request(media, {headers:{'X-Goog-Api-Key':key}, signal:AbortSignal.timeout(6000), cache:'no-store'});
  if (!response.ok) throw Error('Photo unavailable.');
  const url = new URL((await response.json()).photoUri);
  if (url.protocol !== 'https:' || !(url.hostname === 'googleusercontent.com' || url.hostname.endsWith('.googleusercontent.com'))) throw Error('Photo unavailable.');
  return {photo:{kind:'google',url:url.href, source:googleLink(photo.googleMapsUri) || googleLink(place.googleMapsUri),
    authors:(photo.authorAttributions || []).slice(0,10).map((author:any) => ({
      name:typeof author.displayName === 'string' ? author.displayName.slice(0,200) : 'Google Maps contributor',
      uri:googleLink(author.uri),
      photoUri:typeof author.photoUri==='string'&&/^https:\/\/([\w-]+\.)*googleusercontent\.com\//.test(author.photoUri)?author.photoUri:undefined,
    }))}};
}

export async function placeWebsitePhoto(placeId: string, key: string, request: typeof fetch, website = officialWebsitePhoto) {
  const {websiteUri} = await placeDetails(placeId, key, request, 'websiteUri');
  if (typeof websiteUri === 'string' && /^https?:\/\//i.test(websiteUri)) {
    try { return await website(websiteUri); } catch { /* No usable website image. */ }
  }
  return {photo:null};
}

export async function freshPlacePhoto(placeId: string, key: string, request: typeof fetch = fetch, website=officialWebsitePhoto, maxWidthPx=800) {
  const place = await placeDetails(placeId, key, request);
  const photos = suitablePhotos(place);
  const photo = photos.find(p => validPhotoResource(p.name, placeId));
  if (photo) {
    try { return await placeMedia(placeId, place, photo, key, request, maxWidthPx); }
    catch (mediaError) {
      // Browsing reserves a single media lookup. The site can still supply an
      // image if that reference expired or the provider failed to resolve it.
      const fallback = await placeWebsitePhoto(placeId, key, request, website);
      if (fallback.photo) return fallback;
      throw mediaError;
    }
  }
  if (photos.length) throw Error('Invalid photo resource.');
  return placeWebsitePhoto(placeId, key, request, website);
}
