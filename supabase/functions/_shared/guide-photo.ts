import photoIds from './guide-photo-ids.json' with {type: 'json'};

// Same two guide regions recognized by the planner's destination picker.
export function guidePhotoId(name: string, city: string): string | undefined {
  const area = city.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  let places: Record<string, string>;
  if (/\b(toronto|ontario|markham|richmond\s*hill|north\s*york|vaughan|scarborough|mississauga|oakville|hamilton)\b/.test(area)) {
    places = photoIds.Ontario;
  } else if (/\bsao\s*paulo\b/.test(area)) {
    places = photoIds.Brazil;
  } else {
    return;
  }
  const key = name.toLowerCase();
  if (Object.hasOwn(places, key)) return places[key];
}
