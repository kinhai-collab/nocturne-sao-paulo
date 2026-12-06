/* No provider credentials leave this module. Network and signature verification
   are injected so the native exchange can be tested without provider access. */
export const WEB_ORIGIN = 'https://kinhai-collab.github.io';
export const NATIVE_ORIGIN = 'capacitor://localhost';
const allowedOrigins = new Set([WEB_ORIGIN, NATIVE_ORIGIN]);
export const isAllowedOrigin = (origin: string | null) => origin !== null && allowedOrigins.has(origin);
export function reflectOrigin(response: Response, origin: string | null): Response {
  const headers = new Headers(response.headers);
  headers.delete('Access-Control-Allow-Origin');
  if (isAllowedOrigin(origin)) headers.set('Access-Control-Allow-Origin', origin!);
  headers.set('Vary', 'Origin');
  return new Response(response.body, {status: response.status, statusText: response.statusText, headers});
}

export const GOOGLE_WEB_CLIENT_ID = '701098268942-l2sf5ldelqt3b4q1jro8cppv18bcvdlq.apps.googleusercontent.com';
export const MICROSOFT_CLIENT_ID = 'f3b49437-bb05-4ea3-a4cb-9925ea767320';
export const MICROSOFT_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
export const MICROSOFT_ISSUER = 'https://login.microsoftonline.com/' + MICROSOFT_TENANT + '/v2.0';
export const MICROSOFT_REDIRECT = 'msauth.com.kinhai.enkai.beta://auth';
const googleClientPattern = /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$(?![\s\S])/;
const generic = "Sign-in didn't finish. Try again.";
export class NativeAuthError extends Error {
  constructor(public status = 401, message = generic) { super(message); }
}
export type Claims = {sub?: string; [key: string]: unknown};
type VerifyOptions = {audience: string; issuer: string | string[]; algorithms: string[]; requiredClaims: string[]};
export type SignatureVerifier = (token: string, options: VerifyOptions) => Promise<{payload: Claims}>;

// The default is deliberately web-only. The native path must explicitly supply
// its registered iOS audience; neither path accepts a caller-supplied audience.
export async function verifyGoogleIdentity(token: string, verify: SignatureVerifier, audience = GOOGLE_WEB_CLIENT_ID) {
  const {payload} = await verify(token, {audience, issuer: ['accounts.google.com', 'https://accounts.google.com'],
    algorithms: ['RS256'], requiredClaims: ['sub', 'exp', 'iat']});
  if (!payload.sub || !/^\d{1,255}$/.test(payload.sub) || payload.email_verified !== true ||
      (payload.azp && payload.azp !== audience)) throw new NativeAuthError();
  return payload;
}
export async function verifyMicrosoftIdentity(token: string, verify: SignatureVerifier) {
  const {payload} = await verify(token, {audience: MICROSOFT_CLIENT_ID, issuer: MICROSOFT_ISSUER,
    algorithms: ['RS256'], requiredClaims: ['sub', 'exp', 'iat', 'tid']});
  if (payload.tid !== MICROSOFT_TENANT || typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 255) throw new NativeAuthError();
  return payload;
}

type Proof = {code: string; codeVerifier: string; nonce: string};
export type NativeInput = Proof & {action: 'native-signin'; provider: 'google' | 'microsoft'; persistent: boolean; link?: Proof};
const proofValid = (value: unknown): value is Proof => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  return typeof p.code === 'string' && p.code.length >= 1 && p.code.length <= 2048 && !/\s/.test(p.code) &&
    typeof p.codeVerifier === 'string' && !/\s/.test(p.codeVerifier) && /^[A-Za-z0-9._~-]{43,128}$/.test(p.codeVerifier) &&
    typeof p.nonce === 'string' && !/\s/.test(p.nonce) && /^[A-Za-z0-9._~-]{16,128}$/.test(p.nonce);
};
export function validateNativeInput(value: unknown): asserts value is NativeInput {
  if (!proofValid(value)) throw new NativeAuthError();
  const input = value as NativeInput;
  if (input.action !== 'native-signin' || !['google', 'microsoft'].includes(input.provider) ||
      typeof input.persistent !== 'boolean' ||
      (input.link !== undefined && (input.provider !== 'microsoft' || !proofValid(input.link)))) throw new NativeAuthError();
}
type Dependencies = {googleIosClientId?: string; fetch: typeof fetch; verifyGoogle: SignatureVerifier; verifyMicrosoft: SignatureVerifier};
async function exchange(provider: 'google' | 'microsoft', proof: Proof, deps: Dependencies): Promise<Claims> {
  const google = provider === 'google';
  const clientId = google ? deps.googleIosClientId : MICROSOFT_CLIENT_ID;
  if (google && (!clientId || !googleClientPattern.test(clientId)))
    throw new NativeAuthError(503, "Google sign-in for the app isn't set up yet.");
  const redirect = google ? 'com.googleusercontent.apps.' + clientId!.replace(/\.apps\.googleusercontent\.com$/, '') + ':/oauth2redirect'
    : MICROSOFT_REDIRECT;
  let idToken: unknown;
  try {
    const response = await deps.fetch(google ? 'https://oauth2.googleapis.com/token'
      : 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token', {
      method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
      body: new URLSearchParams({client_id: clientId!, code: proof.code, code_verifier: proof.codeVerifier,
        redirect_uri: redirect, grant_type: 'authorization_code', ...(google ? {} : {scope: 'openid profile email'})}),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new NativeAuthError(502);
    // Keep only the ID token long enough to verify it; never retain access or refresh tokens.
    idToken = (await response.json()).id_token;
  } catch { throw new NativeAuthError(502); }
  if (typeof idToken !== 'string' || !idToken) throw new NativeAuthError();
  const claims = google ? await verifyGoogleIdentity(idToken, deps.verifyGoogle, clientId!)
    : await verifyMicrosoftIdentity(idToken, deps.verifyMicrosoft);
  idToken = undefined;
  if ((google && claims.azp !== undefined && claims.azp !== clientId) || claims.nonce !== proof.nonce) throw new NativeAuthError();
  return claims;
}
export async function exchangeNativeSignIn(input: unknown, deps: Dependencies) {
  validateNativeInput(input);
  // Check registration before redeeming either one-time code in a linking flow.
  if ((input.provider === 'google' || input.link) && !googleClientPattern.test(deps.googleIosClientId || ''))
    throw new NativeAuthError(503, "Google sign-in for the app isn't set up yet.");
  try {
    const identity = await exchange(input.provider, input, deps);
    const linkedGoogle = input.link ? await exchange('google', input.link, deps) : undefined;
    // Project only the identity fields used by the existing account/session path.
    const picture = input.provider === 'google' ? identity.picture : linkedGoogle?.picture;
    return {provider: input.provider, persistent: input.persistent, sub: identity.sub!, name: identity.name,
      email: identity.email, ...(linkedGoogle ? {googleSub: linkedGoogle.sub!, googleEmail: linkedGoogle.email} : {}),
      ...(typeof picture === 'string' ? {picture} : {})};
  } catch (error) {
    if (error instanceof NativeAuthError) throw error;
    throw new NativeAuthError();
  }
}
