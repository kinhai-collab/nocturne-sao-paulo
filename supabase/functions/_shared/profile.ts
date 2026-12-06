// Client-supplied inputs never determine the account key, storage path,
// provider picture or Gravatar hash. The RPC resolves all four.
type Args = Record<string, unknown>;
type DB = {
  rpc(fn: string, args: Args): PromiseLike<{data: any; error: unknown}>;
  storage: {from(bucket: string): {
    upload(path: string, bytes: Uint8Array, options: {contentType: string; upsert: false; cacheControl: string}): PromiseLike<{error: unknown}>;
    remove(paths: string[]): PromiseLike<{error: unknown}>;
    createSignedUrls(paths: string[], seconds: number): PromiseLike<{
      data: {path: string | null; signedUrl: string | null; error: string | null}[] | null; error: unknown;
    }>;
  }};
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validPath = (value: unknown): value is string => typeof value === 'string' &&
  value.length <= 78 && /^[0-9a-f-]{36}\/[0-9a-f-]{36}\.(webp|jpg)$/.test(value);
const colors = ['#784635','#365886','#366755','#77446e','#74561f','#3e5e6d','#655385','#745246'];
const unavailable = {error: 'Profile unavailable. Please try again.'};
export const MAX_AVATAR_BYTES = 150 * 1024;
export const AVATAR_URL_SECONDS = 300;

export function googlePicture(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
        /(^|\.)(googleusercontent\.com|ggpht\.com)$/.test(url.hostname) ? url.href : null;
  } catch { return null; }
}

export type ProfileCaptureProof = {sessionDigest: string} | {linkedMicrosoft: string};

export async function captureProfileIdentity(db: DB, account: string, claim: unknown, email: unknown, proof: ProfileCaptureProof) {
  try {
    const url = googlePicture(claim);
    const normalized = typeof email === 'string' ? email.trim().toLowerCase() : '';
    let hash: string | undefined;
    if (normalized.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalized)) {
      const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(normalized));
      hash = Array.from(new Uint8Array(digest),b => b.toString(16).padStart(2,'0')).join('');
    }
    if (!url && claim !== null && !hash) return;
    // A returned RPC error also leaves the refresh for the next verified sign-in.
    await db.rpc('meal_profile_action', {actor: account, actor_name: '', operation: 'provider',
      ...('sessionDigest' in proof ? {session_digest: proof.sessionDigest} : {}),
      payload: {...('linkedMicrosoft' in proof ? {linkedMicrosoft: proof.linkedMicrosoft} : {}),
        ...(url || claim === null ? {url} : {}), ...(hash ? {hash} : {})}});
  } catch { /* The next verified sign-in can refresh the profile. */ }
}

const fourCC = (bytes: Uint8Array, offset: number) => String.fromCharCode(...bytes.subarray(offset,offset + 4));

function isWebP(bytes: Uint8Array) {
  if (bytes.length < 20 || fourCC(bytes,0) !== 'RIFF' || fourCC(bytes,8) !== 'WEBP') return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(4,true) !== bytes.length - 8) return false;
  let image = false, offset = 12;
  while (offset + 8 <= bytes.length) {
    const kind = fourCC(bytes,offset), size = view.getUint32(offset + 4,true), start = offset + 8;
    if (size > bytes.length - start) return false;
    if (kind === 'VP8 ' && size >= 10 && bytes[start + 3] === 0x9d && bytes[start + 4] === 1 && bytes[start + 5] === 0x2a) image = true;
    if (kind === 'VP8L' && size >= 5 && bytes[start] === 0x2f) image = true;
    offset = start + size + (size % 2);
  }
  return image && offset === bytes.length;
}

function isJpeg(bytes: Uint8Array) {
  if (bytes.length < 12 || bytes[0] !== 255 || bytes[1] !== 216 ||
      bytes[bytes.length - 2] !== 255 || bytes[bytes.length - 1] !== 217) return false;
  let offset = 2, frame = false;
  while (offset + 4 < bytes.length && bytes[offset++] === 255) {
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++], size = (bytes[offset] << 8) + bytes[offset + 1];
    if (size < 2 || offset + size > bytes.length - 2) return false;
    if ([0xc0,0xc1,0xc2].includes(marker) && size >= 11) frame = true;
    if (marker === 0xda) return frame && size >= 8 && offset + size < bytes.length - 2;
    offset += size;
  }
  return false;
}

export function avatarBytes(mime: unknown, data: unknown): Uint8Array | null {
  if (mime !== 'image/jpeg' && mime !== 'image/webp' || typeof data !== 'string' || !data ||
      data.length > Math.ceil(MAX_AVATAR_BYTES / 3) * 4 || data.length % 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
  try {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
    return bytes.length <= MAX_AVATAR_BYTES && (mime === 'image/jpeg' ? isJpeg(bytes) : isWebP(bytes)) ? bytes : null;
  } catch { return null; }
}

// Remove through Storage so the physical blob is erased. Failed removal or
// acknowledgement leaves durable, unowned keys for the next authenticated
// profile operation. The database also reaps uploads interrupted mid-request.
export async function drainAvatarCleanup(db: DB, immediate?: unknown, abandonPath?: string) {
  const paths = new Set(Array.isArray(immediate) ? immediate.filter(validPath) : []);
  try {
    const queued = await db.rpc('meal_avatar_cleanup', abandonPath ? {abandon_path: abandonPath} : {});
    if (Array.isArray(queued.data)) for (const key of queued.data) if (validPath(key)) paths.add(key);
  } catch { /* The deletion RPC already authorized its immediate paths. */ }
  const keys = [...paths];
  for (let offset = 0; offset < keys.length; offset += 50) {
    try {
      const batch = keys.slice(offset, offset + 50);
      const removed = await db.storage.from('avatars').remove(batch);
      if (!removed.error) await db.rpc('meal_avatar_cleanup',{removed_paths: batch});
    } catch { /* Retain unacknowledged keys for retry. */ }
  }
}

type StoredProfile = {
  name: string; colorIndex: number; path: string | null; provider: string | null;
  gravatarHash: string | null; bio: string; gravatarEnabled?: boolean; gravatarReady?: boolean; showBio?: boolean;
};
function present(profile: StoredProfile, signed: Map<string,string>) {
  const candidates: {source: string; url: string}[] = [];
  const uploadUrl = profile.path && signed.get(profile.path);
  if (uploadUrl) candidates.push({source: 'upload', url: uploadUrl});
  const provider = googlePicture(profile.provider);
  if (provider) candidates.push({source: 'provider', url: provider});
  if (profile.gravatarHash && /^[0-9a-f]{64}$/.test(profile.gravatarHash)) {
    candidates.push({source: 'gravatar', url: 'https://www.gravatar.com/avatar/' + profile.gravatarHash + '?s=256&d=404'});
  }
  const name = profile.name, parts = name.split(/\s+/u).filter(Boolean);
  const initials = [parts[0], ...(parts.length > 1 ? [parts[parts.length - 1]] : [])]
    .filter(Boolean).map(p => Array.from(p)[0]).join('').toLocaleUpperCase() || 'E';
  const fallbackUrls = candidates.slice(1).map(c => c.url);
  return {name, initials, color: colors[profile.colorIndex] || colors[0],
    source: candidates[0]?.source || 'initials', url: candidates[0]?.url || null,
    fallbackUrls, bio: profile.bio,
    ...(profile.showBio !== undefined ? {showBio: profile.showBio, gravatarEnabled: profile.gravatarEnabled,
      gravatarReady: profile.gravatarReady, hasUpload: !!profile.path} : {})};
}
async function signedProfiles(db: DB, profiles: Record<string,StoredProfile>) {
  const paths = [...new Set(Object.values(profiles).map(p => p.path).filter(validPath))];
  const signed = new Map<string,string>();
  if (paths.length) {
    try {
      const {data,error} = await db.storage.from('avatars').createSignedUrls(paths,AVATAR_URL_SECONDS);
      if (!error) for (const row of data || []) {
        if (!row.error && row.path && paths.includes(row.path) && row.signedUrl) signed.set(row.path,row.signedUrl);
      }
    } catch { /* A temporarily unavailable upload falls through to the next source. */ }
  }
  return Object.fromEntries(Object.entries(profiles).map(([id,profile]) => [id,present(profile,signed)]));
}

export async function profileAction(db: DB, actor: string, name: string, input: Args, sessionDigest?: string) {
  const rpc = (operation: string, payload: Args = {}) => db.rpc('meal_profile_action',
    {actor, actor_name: name, operation, payload, ...(sessionDigest ? {session_digest: sessionDigest} : {})});
  try {
    let result;
    switch (input.action) {
      case 'profile-get':
        if (input.connectionId === undefined) result = await rpc('get');
        else if (typeof input.connectionId === 'string' && uuid.test(input.connectionId)) result = await rpc('connection',{ids:[input.connectionId.toLowerCase()]});
        else return unavailable;
        break;
      case 'profile-list': {
        const ids = input.connectionIds;
        if (!Array.isArray(ids) || ids.length > 50 || !ids.every(id => typeof id === 'string' && uuid.test(id))) return unavailable;
        result = await rpc('list',{ids:[...new Set(ids.map(id => id.toLowerCase()))]});
        break;
      }
      case 'profile-save': {
        const patch: Args = {};
        if ('bio' in input) {
          if (typeof input.bio !== 'string' || Array.from(input.bio).length > 280 || input.bio.includes('\0')) return {error:'Keep your bio to 280 characters.'};
          patch.bio = input.bio;
        }
        for (const key of ['showBio','gravatarEnabled']) if (key in input) {
          if (typeof input[key] !== 'boolean') return unavailable;
          patch[key] = input[key];
        }
        if (!Object.keys(patch).length) return unavailable;
        result = await rpc('save',patch);
        break;
      }
      case 'profile-remove': result = await rpc('remove'); break;
      case 'profile-upload': {
        const bytes = avatarBytes(input.mime,input.data);
        if (!bytes) return {error:'Choose a JPEG or WebP image of 150 KB or less.'};
        const reserved = await rpc('reserve',{mime:input.mime});
        const path = reserved.data?.path;
        if (reserved.error || !validPath(path)) return unavailable;
        try {
          const written = await db.storage.from('avatars').upload(path,bytes,{contentType:input.mime as string,cacheControl:'0',upsert:false});
          if (written.error) throw new Error();
          result = await rpc('publish',{path});
          if (result.error || !result.data?.profile) throw new Error();
        } catch {
          await drainAvatarCleanup(db, [], path);
          return unavailable;
        }
        break;
      }
      default: return unavailable;
    }
    if (result.error || !result.data || result.data.error) return unavailable;
    await drainAvatarCleanup(db,result.data.avatarCleanup);
    if (result.data.profiles) return {profiles: await signedProfiles(db,result.data.profiles)};
    if (!result.data.profile) return unavailable;
    return {profile: (await signedProfiles(db,{own:result.data.profile})).own};
  } catch { return unavailable; }
}
