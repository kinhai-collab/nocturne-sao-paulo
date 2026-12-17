/* Native-only authorization code flow. Transient OAuth values stay in memory. */
(() => {
  'use strict';
  const cap = window.Capacitor;
  if (!cap?.isNativePlatform?.()) return;
  const auth = cap.registerPlugin ? cap.registerPlugin('EnkaiAuth') : cap.Plugins?.EnkaiAuth;
  const config = window.ENKAI_NATIVE_CONFIG;
  const googleId = /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$(?![\s\S])/;
  const notConfigured = "Google sign-in for the app isn't set up yet. Use Outlook for now.";
  const friendly = provider => (provider === 'google' ? 'Google' : 'Outlook') + " sign-in didn't finish. Try again.";
  const failure = (provider, code = 'failed') => Object.assign(Error(friendly(provider)), {code});
  const base64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
  let running = false;

  async function authorizeCalendar(url) {
    const callback = await auth.start({url, callbackScheme: 'enkai'});
    const prefix = 'enkai://calendar?';
    const raw = callback?.url;
    if (typeof raw !== 'string' || raw.length > 200 || !raw.startsWith(prefix))
      throw Error('Invalid calendar return.');
    const query = raw.slice(prefix.length);
    const params = new URLSearchParams(query);
    const status = params.get('calendar'), theme = params.get('theme'), meal = params.get('meal');
    // Only canonical query fields from the calendar callback can cross into the planner.
    const validMeal = meal !== null && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(meal);
    if (params.toString() !== query || [...params].length !== 3 ||
        !['connected', 'cancelled', 'failed', 'unavailable'].includes(status) ||
        !['supper-club', 'after-hours'].includes(theme) ||
        !(validMeal || params.get('view') === 'settings'))
      throw Error('Invalid calendar return.');
    return {status, theme, meal};
  }

  async function authorize(provider, openingInvite = false, loginHint) {
    if (provider === 'google' && !googleId.test(config?.googleIosClientId || ''))
      throw Object.assign(Error(notConfigured), {code: 'not-configured'});
    const clientId = provider === 'google' ? config.googleIosClientId : config.microsoftClientId;
    const scheme = provider === 'google'
      ? 'com.googleusercontent.apps.' + clientId.replace(/\.apps\.googleusercontent\.com$/, '')
      : 'msauth.com.kinhai.enkai.beta';
    const redirect = provider === 'google' ? scheme + ':/oauth2redirect' : config.microsoftRedirectUri;
    const state = random(), nonce = random(), codeVerifier = random();
    const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier))));
    const url = new URL(provider === 'google' ? 'https://accounts.google.com/o/oauth2/v2/auth'
      : 'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize');
    url.search = new URLSearchParams({client_id: clientId, redirect_uri: redirect, response_type: 'code',
      scope: provider === 'google' ? 'openid email profile' : 'openid profile email', state, nonce,
      code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account',
      ...(provider === 'microsoft' ? {response_mode: 'query'} : {})}).toString();
    if (openingInvite && provider === 'microsoft') {
      url.searchParams.delete('prompt');
      if (loginHint) url.searchParams.set('login_hint', loginHint);
    }
    let result;
    try { result = await auth.start({url: url.href, callbackScheme: scheme}); }
    catch (error) { throw failure(provider, error?.code === 'cancelled' ? 'cancelled' : 'failed'); }
    try {
      const callback = new URL(result.url), expected = new URL(redirect);
      if (callback.protocol !== expected.protocol || callback.host !== expected.host ||
          callback.pathname !== expected.pathname || callback.username || callback.password || callback.hash ||
          callback.searchParams.getAll('state').length !== 1 || callback.searchParams.get('state') !== state ||
          callback.searchParams.has('error') || callback.searchParams.getAll('code').length !== 1)
        throw failure(provider);
      const code = callback.searchParams.get('code');
      if (!code || code.length > 2048 || /\s/.test(code)) throw failure(provider);
      return {code, codeVerifier, nonce};
    } catch { throw failure(provider); }
  }

  async function signIn(provider, {persistent = false, linking = false, openingInvite = false, loginHint} = {}) {
    if (!['google', 'microsoft'].includes(provider) || running) throw failure(provider);
    running = true;
    try {
      // Linking always proves Microsoft first, then Google, before one backend request.
      if (linking) provider = 'microsoft';
      const proof = await authorize(provider, openingInvite && !linking, loginHint);
      const link = linking ? await authorize('google') : undefined;
      const response = await fetch(new URL('meal-planner', window.POLL_CONFIG.endpoint).href, {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({action: 'native-signin', provider, ...proof, persistent, ...(link ? {link} : {})}),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !/^nocturne_[a-f0-9]{64}$/.test(data.token) || data.provider !== provider) {
        if (data.error === "Google sign-in for the app isn't set up yet.")
          throw Object.assign(Error(notConfigured), {code: 'not-configured'});
        if ([409, 503].includes(response.status) && typeof data.error === 'string' && data.error.length <= 200)
          throw Object.assign(Error(data.error), {code: 'failed'});
        throw failure(provider);
      }
      return {token: data.token, provider};
    } catch (error) {
      if (['cancelled', 'not-configured', 'failed'].includes(error?.code)) throw error;
      throw failure(provider);
    } finally { running = false; }
  }
  window.EnkaiNativeApp = Object.freeze({native: true, signIn, authorizeCalendar});
})();
