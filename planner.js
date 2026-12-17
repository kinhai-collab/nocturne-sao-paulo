'use strict';

// MSAL monitors this URL in a hidden iframe. Leave its response and the parent's session alone.
const microsoftResponseFrame = window !== window.top && /[#?&](?:code|state|error)=/.test(location.hash + location.search);
function onPlannerEvent(target, type, listener, options) {
  if (!microsoftResponseFrame) target.addEventListener(type, listener, options);
}

const root = document.querySelector('#planner');
function dashboardImageEvent(event) {
  const image = event.target;
  if (!image.matches?.('.next-up-photo, .dash-row-thumb img')) return;
  if (event.type === 'load') {
    image.classList.add('is-ready');
    return;
  }
  const card = image.closest('[data-action="meal"]');
  const id = card?.dataset.id;
  const fromDevice = image.dataset?.devicePhoto !== undefined;
  const meal = id && state.meals.find(item => item.id === id);
  if (meal && credential) {
    const name = photoRestaurant(meal);
    discardDinnerPhoto(id, name, venueMaps(name, meal), image.getAttribute('src'), fromDevice);
  }
  const credit = image.nextElementSibling;
  if (credit?.matches('.next-up-credit, .dash-thumb-credit')) credit.remove();
  image.remove();
  const attempt = Number(image.dataset?.attempt);
  if (id && ['google','website'].includes(image.dataset?.photoKind)) {
    card.classList.add('no-photo');
    const nextAttempt = fromDevice ? attempt : image.dataset.photoKind === 'website' ? 3 : attempt + 1;
    retryDashboardPhoto(card, nextAttempt, fromDevice);
  }
}
onPlannerEvent(root, 'load', dashboardImageEvent, true);
onPlannerEvent(root, 'error', dashboardImageEvent, true);
onPlannerEvent(root, 'submit',event=>{
  if(event.target.dataset.form==='diet-save') {event.preventDefault();saveOwnDiet(event.target);}
});
const panel = document.querySelector('#panel');
const notice = document.querySelector('#notice');
const storageKey = 'nocturne-planner-preview-v1';
const durations = [60, 90, 120, 150, 180, 240];
const statuses = ['Unbooked', 'Booked', 'Confirmed', 'In-person booking only'];
const blank = { meals: [], wishes: [], people: [], busy: [] };
let state;
try { state = microsoftResponseFrame ? structuredClone(blank) : { ...structuredClone(blank), ...JSON.parse(localStorage.getItem(storageKey)) }; }
catch { state = structuredClone(blank); }
state.meals = [];
state.dashboardStale = false;
state.dashboardCacheFailed = false;
let {view, segment: savedSegment} = microsoftResponseFrame ? {} : readPlannerRoute();
let activeMeal = null;
let activeWish = null;
let noticeTimer;
const rememberedSessionKey = 'nocturne-planner-session';
const tabSessionKey = 'enkai-tab-session';
let credential = '';
let lastMealRefresh = 0;
let dashboardRefreshing = false;
let restoringSignIn = false;
const agentChecks = new Map();
const hostChoices = new Map();

function savedSession() {
  try {
    const tab=JSON.parse(sessionStorage.getItem(tabSessionKey));
    if(tab)return {...tab,persistent:false};
    const saved=JSON.parse(localStorage.getItem(rememberedSessionKey));
    return saved ? {...saved,persistent:true} : null;
  }
  catch { return null; }
}
function removeStoredSession() {
  try { localStorage.removeItem(rememberedSessionKey); } catch {}
  try { sessionStorage.removeItem(tabSessionKey); } catch {}
}
function forgetSession() {
  removeStoredSession();
  globalThis.EnkaiDashboardCache?.clear();
}
function storeSession(token, persistent) {
  if (savedSession()?.token !== token && state.dashboardStale) {
    state.meals = [];
    state.dashboardStale = false;
    state.dashboardCacheFailed = false;
    pendingMealId = null;
  }
  const saved = JSON.stringify({ token, provider, persistent });
  removeStoredSession();
  (persistent ? localStorage : sessionStorage).setItem(persistent ? rememberedSessionKey : tabSessionKey, saved);
  void globalThis.EnkaiDashboardCache?.selectSession(token, persistent, savedSession);
  if (panel.dinnerRefresh && token !== panel.dinnerRefresh.session) stopDinnerRefresh();
  credential = token;
}
async function nativeSignIn(selectedProvider, persistent, linking = false) {
  if (signingIn) return;
  signingIn = true;
  try {
    const openingInvite = Boolean(invite) && !linking;
    if (openingInvite) persistent = true;
    const loginHint = openingInvite && selectedProvider === 'microsoft' ? signInHint('microsoft')?.hint : undefined;
    const result = await window.EnkaiNativeApp.signIn(selectedProvider, {persistent, linking, openingInvite, loginHint});
    clearSocialData();
    provider = result.provider;
    storeSession(result.token, persistent);
    if (linking) {
      clearAccountPlaceLists();
      render();
      await refresh();
      await loadAccountPlaceLists();
      loadSocialInvitations();
      startNotifications();
      if (panel.open) panel.close();
      message('Accounts linked. Both sign-in methods now open the same planner.');
    } else {
      recordSignIn(persistent, provider);
      // Native OAuth exchanges the code on the server. Only the existing account API exposes the email.
      if (persistent) void nativeSignInHint(result);
      await finishSignIn();
    }
  } catch (error) {
    if (error.code !== 'cancelled') message(error.message);
  } finally { signingIn = false; }
}
async function nativeSignInHint({token, provider: method}) {
  try {
    const info = await api('account-info');
    if (credential === token && savedSession()?.token === token && info?.provider === method && info.email)
      recordSignIn(true, method, info.email);
  } catch {}
}
async function rememberSession(persistent = true, silentAuth) {
  try {
    const { token } = await api('remember', { persistent }, silentAuth);
    if (silentAuth) {
      if (!silentAuth.current() || !/^nocturne_[a-f0-9]{64}$/.test(token)) return false;
      provider = silentAuth.provider;
    }
    storeSession(token, persistent);
    return true;
  } catch {
    if (silentAuth) return false;
    // Still survive a reload for the remaining lifetime of the provider token.
    try { if (credential) storeSession(credential, false); } catch {}
    message('Signed in for this visit. Longer sign-in could not be saved.');
    return false;
  }
}
async function restoreSession() {
  const saved = savedSession();
  const cache = globalThis.EnkaiDashboardCache;
  if (!saved?.token) { cache?.clear(); return; }
  const previousCredential = credential;
  const hasEntries = cache?.hasEntries();
  const selected = cache?.selectSession(saved.token, saved.persistent === true, savedSession);
  if (hasEntries) {
    await selected;
    if (credential !== previousCredential || savedSession()?.token !== saved.token) return;
    const meals = cache.read();
    if (meals && view === 'dashboard' && !invite) {
      state.meals = meals;
      state.dashboardStale = true;
      state.dashboardCacheFailed = false;
    }
  }
  credential = saved.token;
  provider = saved.provider === 'microsoft' ? 'microsoft' : 'google';
  try { await finishSignIn(); }
  catch (error) {
    if (credential !== saved.token) return;
    credential = ''; clearAccountPlaceLists(); render(); message(error.message);
  }
}
async function signOut() {
  state.meals = [];
  globalThis.EnkaiDashboardCache?.clear();
  clearSignedInView();
  render();
  const saved = savedSession();
  const token = saved?.token || credential;
  let revokeError = '';
  if (token.startsWith('nocturne_')) {
    credential = token;
    try { await api('signout'); }
    catch (error) { revokeError = error.message; }
  }
  finishSignOut();
  if (revokeError) message('Signed out on this browser. ' + revokeError);
}
function clearSignedInView() {
  if (panel.dinnerRefresh) stopDinnerRefresh();
  clearSocialData();
  clearAccountPlaceLists();
  activeMeal=null;
  if(panel.open)panel.close();
  panel.innerHTML='';
}
function finishSignOut() {
  forgetSession();
  try {
    localStorage.removeItem(signInHintKey);
    if (!window.EnkaiNativeApp?.native) localStorage.setItem(explicitSignOutKey, '1');
  } catch {}
  credential = '';
  restoringSignIn = false;
  // Discard account reads started while the saved session was being revoked.
  clearSocialData();
  try { sessionStorage.removeItem(planDraftKey); sessionStorage.removeItem(responseDraftKey); } catch {}
  state.meals = [];
  state.dashboardStale = false;
  state.dashboardCacheFailed = false;
  pendingMealId = null;
  calendarAccount=null;calendarStatusAt=0;calendarChecks.clear();
  agentChecks.clear();if(typeof agentConversations!=='undefined')agentConversations.clear();hostChoices.clear();
  view = 'dashboard';
  if (!window.EnkaiNativeApp?.native) {
    window.google?.accounts?.id?.disableAutoSelect();
    microsoftClient?.clearCache().catch(()=>{});
  }
  render();
}

const rememberSelected = (fallback = true) =>
  panel.querySelector('[data-google-remember], [data-remember-me]')?.checked ?? fallback;
let provider = 'google';
const microsoftFlowKey = 'nocturne-microsoft-flow';
let microsoftClient;
let signingIn = false;
let requestInFlight = false;
let invite = new URLSearchParams(location.hash.slice(1)).get('invite');
let invitationPreview = null;
let inviteError = '';
let pendingMealId = new URLSearchParams(location.hash.slice(1)).get('meal');
const plannerUrl = new URL(location.href);
const restaurantName = plannerUrl.searchParams.get('restaurant')?.trim().slice(0, 120);
let guideBooking = restaurantName ? {
  name: restaurantName,
  location: plannerUrl.searchParams.get('location')?.trim().slice(0, 120),
} : null;
const openSignIn = Boolean(invite) || Boolean(pendingMealId) || Boolean(guideBooking) || plannerUrl.searchParams.get('signin') === '1';
function applyPlannerTheme(theme) {
  if (!['supper-club', 'after-hours'].includes(theme)) return;
  document.body.dataset.plannerTheme = theme;
  const url = new URL(location.href);
  url.searchParams.set('theme', theme);
  history.replaceState(history.state, '', url);
  const brand=document.querySelector('header .brand');
  if(brand) {const home=new URL('planner.html',location.href);home.searchParams.set('theme',theme);brand.href=home;}
}
if (!microsoftResponseFrame) applyPlannerTheme(plannerUrl.searchParams.get('theme') || 'supper-club');
if (!microsoftResponseFrame && openSignIn) {
  const url = new URL(location.href);
  url.searchParams.delete('signin');
  history.replaceState(history.state, '', url);
}

const endpoint = new URL('meal-planner', window.POLL_CONFIG.endpoint).href;

async function api(action, payload = {}, silentAuth) {
  pendingPlannerRequests++;
  try { return await plannerRequest(action, payload, silentAuth); }
  finally { pendingPlannerRequests--; }
}
let pendingPlannerRequests = 0;
async function plannerRequest(action, payload, silentAuth) {
  const session = silentAuth?.credential ?? credential;
  const method = silentAuth?.provider ?? provider;
  const response = await fetch(endpoint, {
    method: 'POST',
    signal: silentAuth?.signal,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + session, ...(method === 'microsoft' ? { 'Authorization-Provider': 'microsoft' } : {}) },
    body: JSON.stringify({ action, ...payload }),
  });
  const data = await response.json().catch(() => ({}));
  if (response.ok && action === 'list' && !Array.isArray(data)) throw Error('Could not load your meals.');
  if (!silentAuth && response.status === 401 && !action.startsWith('profile-') && !['signout','delete-account','account-info'].includes(action) && !panel.querySelector('[data-deleting-account]') && session === credential) {
    if (panel.dinnerRefresh) stopDinnerRefresh();
    if (credential === savedSession()?.token) forgetSession();
    else globalThis.EnkaiDashboardCache?.clear();
    credential = '';
    restoringSignIn = false;
    state.meals = [];
    state.dashboardStale = false;
    state.dashboardCacheFailed = false;
    agentChecks.clear();if(typeof agentConversations!=='undefined')agentConversations.clear();hostChoices.clear();
    clearSocialData();
    clearAccountPlaceLists();
    persistOpenDraft();
    if (activeMeal) pendingMealId = activeMeal.id;
    if (panel.open) panel.close();
    panel.innerHTML = '';
    render();
    chooseSignIn();
  }
  if (!response.ok) {
    const error=Error(data.error || 'Could not reach the meal planner.');
    error.status=response.status;
    throw error;
  }
  return data;
}
async function refresh(inBackground = false, canApply, paint) {
  const currentCredential = credential;
  const request = ++mealRefreshId;
  if (state.dashboardStale && state.dashboardCacheFailed) {
    state.dashboardCacheFailed = false;
    paintDashboardCacheStatus();
  }
  let meals;
  try { meals = await api('list'); }
  catch (error) {
    if (currentCredential === credential && request === mealRefreshId && state.dashboardStale) {
      state.dashboardCacheFailed = true;
      if (pendingMealId) {
        pendingMealId = null;
        message('Couldn’t load this date right now.');
      }
      paintDashboardCacheStatus();
    }
    throw error;
  }
  if (credential !== currentCredential || request < lastAppliedMealRequest || (inBackground && requestInFlight) ||
      (canApply && (request !== mealRefreshId || !canApply()))) return false;
  const wasStale = state.dashboardStale;
  const waitingInPanel = wasStale && pendingMealId && panel.open &&
    panel.querySelector('[data-meal-updating]')?.closest('[data-action="meal"]')?.dataset.id === pendingMealId;
  const cache = globalThis.EnkaiDashboardCache;
  const sameCards = wasStale && cache.matchesSnapshot(meals, state.meals);
  state.meals = meals;
  lastAppliedMealRequest = request;
  state.dashboardStale = false;
  state.dashboardCacheFailed = false;
  lastMealRefresh = Date.now();
  restoringSignIn = false;
  if (paint) paint(meals);
  else if (wasStale) {
    if (!sameCards && !invite && (view === 'dashboard' || view === 'polls')) renderFreshDashboard();
    else {
      paintDashboardCacheStatus();
      paintDashboardCalendarOffer();
      hydrateDashboardMedia();
    }
  } else {
    if (typeof plannerAi !== 'undefined') plannerAi.refreshDinner();
    render();
  }
  if (wasStale && pendingMealId && !invite && (!panel.open || waitingInPanel)) {
    mealDetails(meals.find(meal => meal.id === pendingMealId));
  }
  if (currentCredential) void cache?.save(meals, currentCredential);
  return true;
}
let mealRefreshId = 0;
let lastAppliedMealRequest = 0;
let lastDashboardRefreshAttempt = 0;
function dashboardCanRefresh() {
  return credential && !restoringSignIn && !signingIn && !invite && !document.hidden &&
    !panel.open && view === 'dashboard' && !document.querySelector('dialog[open], #planner form');
}
async function refreshOnReturn() {
  if (!dashboardCanRefresh() || dashboardRefreshing) return;
  if (requestInFlight || pendingPlannerRequests) return;
  if (Date.now() - Math.max(lastMealRefresh, lastDashboardRefreshAttempt) < 60_000) return;
  const session = credential;
  lastDashboardRefreshAttempt = Date.now();
  dashboardRefreshing = true;
  try {
    const canApply = () => session === credential && !requestInFlight && dashboardCanRefresh();
    if (await refresh(true, canApply) && canApply()) {
      loadSocialInvitations(canApply);
    }
  } catch {
  } finally {
    dashboardRefreshing = false;
  }
}
// Check for existing requests before the calendar and notification visibility handlers start theirs.
onPlannerEvent(document, 'visibilitychange', () => {
  globalThis.disconnectDashboardPhotos?.();
  if (panel.dinnerRefresh) { dinnerRefreshVisibilityChanged(); return; }
  if (document.hidden) return;
  refreshOnReturn();
  globalThis.observeDashboardPhotos?.();
}, true);
onPlannerEvent(window, 'pageshow', event => { if (event.persisted) refreshOnReturn(); }, true);
if (!microsoftResponseFrame) window.Capacitor?.Plugins?.App?.addListener?.('resume', () => refreshOnReturn())?.catch?.(() => {});
async function finishSignIn() {
  const session = credential;
  if (!session) return;
  const fromCache = state.dashboardStale;
  clearSocialData();
  clearAccountPlaceLists();
  if(panel.open)panel.close();
  panel.innerHTML='';
  restoringSignIn = !fromCache;
  calendarAccount = null;
  calendarStatusAt = 0;
  render();
  startNotifications();
  void loadCalendarStatus(true, () => {
    if (restoringSignIn) return;
    if (fromCache) {
      if (!state.dashboardStale) paintDashboardCalendarOffer();
      paintLoadedCalendarStatus();
    } else if (!invite && view === 'dashboard' && !panel.open && !document.querySelector('dialog[open], #planner form')) render();
    else paintLoadedCalendarStatus();
  });
  void loadAccountPlaceLists({background: true});
  try {
    await refresh();
  } catch (error) {
    if (credential !== session) return;
    restoringSignIn = false;
    if (fromCache) return;
    render();
    throw error;
  }
  if (credential !== session) return;
  queueCalendarRefresh();
  if(calendarNotice) {
    const clean=new URL(location.href);clean.searchParams.delete('calendar');history.replaceState(history.state,'',clean);
    message(calendarNoticeMessage(calendarNotice));
  }
  if (fromCache) {
    // Invitations arrive separately from the dinners. Update just their section.
    void loadSocialInvitations(() => false).then(loaded => {
      if (loaded && session === credential && !invite && view === 'dashboard') paintDashboardInvitations();
    });
  } else loadSocialInvitations();
  if (panel.open && panel.querySelector('[data-form=delete-account]')) return;
  if (invite) await openInvitation(invite);
  else if (pendingMealId && !fromCache) mealDetails(state.meals.find(meal => meal.id === pendingMealId));
  else if (guideBooking) {
    const restaurant = guideBooking;
    guideBooking = null;
    const url = new URL(location.href);
    url.searchParams.delete('restaurant');
    url.searchParams.delete('location');
    history.replaceState(history.state, '', url);
    mealForm(restaurant);
  } else if (panel.open && !fromCache) panel.close();
}

async function getMicrosoftClient() {
  if (window.EnkaiNativeApp?.native) return;
  if (microsoftClient) return microsoftClient;
  if (!microsoftClientLoading) microsoftClientLoading = (async () => {
    const { PublicClientApplication } = await import('https://cdn.jsdelivr.net/npm/@azure/msal-browser@4.30.0/+esm');
    const client = new PublicClientApplication({
      auth: {
        clientId: 'f3b49437-bb05-4ea3-a4cb-9925ea767320',
        authority: 'https://login.microsoftonline.com/consumers',
        redirectUri: new URL('planner.html', location.href).href,
        navigateToLoginRequestUrl: false,
      },
      cache: { cacheLocation: 'sessionStorage' },
    });
    await client.initialize();
    microsoftClient = client;
    return client;
  })().finally(() => { microsoftClientLoading = null; });
  return microsoftClientLoading;
}
let microsoftClientLoading;
const signInHintKey = 'enkai-signin-hint';
const explicitSignOutKey = 'enkai-explicit-signout';
function signInHint(method) {
  try {
    const saved = JSON.parse(localStorage.getItem(signInHintKey));
    if (['microsoft', 'google'].includes(saved?.provider) && typeof saved.hint === 'string' &&
        saved.hint && (!method || saved.provider === method)) return saved;
  } catch {}
}
function recordSignIn(persistent, method, hint) {
  try {
    localStorage.removeItem(explicitSignOutKey);
    if (persistent && typeof hint === 'string' && hint.trim()) {
      localStorage.setItem(signInHintKey, JSON.stringify({provider: method, hint: hint.trim(), at: Date.now()}));
    } else localStorage.removeItem(signInHintKey);
  } catch {}
}
function googleEmail(idToken) {
  try {
    const payload = idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), c => c.charCodeAt(0)))).email;
  } catch {}
}
function microsoftHint(account, claims) {
  return account?.username || claims?.login_hint || account?.idTokenClaims?.login_hint;
}
function microsoftAccount(client, hint) {
  const accounts = client.getAllAccounts();
  if (!hint) return client.getActiveAccount?.() || accounts[0];
  return accounts.find(account => account.username?.toLowerCase() === hint.toLowerCase() ||
    account.idTokenClaims?.login_hint === hint);
}
async function startMicrosoft(linking) {
  if (window.EnkaiNativeApp?.native)
    return nativeSignIn('microsoft', linking ? savedSession()?.persistent === true : rememberSelected(), linking);
  try {
    persistOpenDraft();
    const openingInvite = Boolean(invite) && !linking;
    sessionStorage.setItem(microsoftFlowKey, JSON.stringify({ invite, meal: pendingMealId, linking, guideBooking, theme: document.body.dataset.plannerTheme, remember: linking ? savedSession()?.persistent === true : openingInvite || rememberSelected() }));
    const client = await getMicrosoftClient();
    const request = { scopes: ['openid', 'profile'] };
    if (openingInvite) {
      const hint = signInHint('microsoft')?.hint || microsoftHint(microsoftAccount(client));
      if (hint) request.loginHint = hint;
    } else request.prompt = 'select_account';
    await client.loginRedirect(request);
  } catch (error) {
    sessionStorage.removeItem(microsoftFlowKey);
    message('Microsoft sign-in could not start. Try again in your browser.');
  }
}
async function resumeMicrosoft() {
  if (window.EnkaiNativeApp?.native) return;
  const pending = sessionStorage.getItem(microsoftFlowKey);
  if (!pending) return;
  sessionStorage.removeItem(microsoftFlowKey);
  try {
    const saved = savedSession();
    const cache = globalThis.EnkaiDashboardCache;
    if (saved?.token) await cache?.selectSession(saved.token, saved.persistent === true, savedSession);
    else cache?.clear();
    const { invite: savedInvite, meal, linking, remember, theme, guideBooking: savedBooking } = JSON.parse(pending);
    invite = savedInvite;
    pendingMealId = meal || pendingMealId;
    guideBooking = savedBooking ?? guideBooking;
    const result = await (await getMicrosoftClient()).handleRedirectPromise();
    applyPlannerTheme(theme);
    if (!result?.idToken) {
      await restoreSession();
      if (guideBooking && !credential) chooseSignIn();
      return;
    }
    clearSocialData();
    credential = result.idToken;
    provider = 'microsoft';
    render();
    if (linking) { await finishSignIn(); await startSignIn(true, remember); }
    else {
      const persistent = Boolean(invite || remember);
      const remembered = await rememberSession(persistent);
      if (remembered) recordSignIn(persistent, provider, microsoftHint(result.account, result.idTokenClaims));
      await finishSignIn();
    }
  } catch (error) { message(error.message); }
}

function chooseSignIn(quietFallback = false) {
  show(invite ? 'Join this date' : 'Sign in to Enkai', `<div class="stack">
    <p><strong>New to Enkai? No separate sign-up needed.</strong></p>
    <p class="muted">Continue with Google or Outlook to keep your invitations and plans together.</p>
    ${invite && !invitationPreview?.hostRemoved ? '<small>Your host sees your name; nobody sees your calendar.</small>' : ''}
    ${window.EnkaiNativeApp?.native ? '<button type="button" data-action="signin">Continue with Google</button>' : '<div id="planner-google" class="stack"><p>Loading Google sign-in…</p></div>'}
    <button type="button" data-action="microsoft">Continue with Outlook / Microsoft</button><small>Use a personal Outlook, Hotmail or Microsoft account.</small>
    ${invite ? `<small>You'll stay signed in on this browser for 30 days. <a href="privacy.html">Privacy</a></small>` :
      `<label class="option"><input type="checkbox" data-remember-me checked><span>Keep me signed in for 30 days</span></label>
    <small>Otherwise, you’ll stay signed in in this tab for up to 24 hours. <a href="privacy.html">Privacy</a></small>`}
  </div>`);
  if (!window.EnkaiNativeApp?.native) startSignIn(false, rememberSelected(), true, quietFallback);
}

async function startSignIn(linking = false, remember = rememberSelected(!linking), inline = false, quietFallback = false) {
  if (window.EnkaiNativeApp?.native)
    return nativeSignIn(linking ? 'microsoft' : 'google', remember, linking);
  if (signingIn) return;
  signingIn = true;
  if (!inline) show(linking ? 'Link your Google account' : 'Sign in with Google',
    `<div id="planner-google" class="stack"><p class="muted">Loading Google sign-in…</p></div>
    ${linking ? '' : invite ? "<small>You'll stay signed in on this browser for 30 days.</small>" : `<label class="option"><input type="checkbox" data-google-remember ${remember?'checked':''}><span>Remember me on this browser for 30 days</span></label>`}`);
  try {
    if (!window.EnkaiNativeApp?.native && !window.google?.accounts?.id) await loadGoogleIdentity();
    google.accounts.id.initialize({
      client_id: window.POLL_CONFIG.googleClientId,
      callback: async result => {
        try {
          if (linking) {
            await api('link', { googleCredential: result.credential });
            clearSocialData();
            clearAccountPlaceLists();
            render();
            await rememberSession(remember);
            await refresh();
            await loadAccountPlaceLists();
            loadSocialInvitations();
            startNotifications();
            if (panel.open) panel.close();
            message('Accounts linked. Both sign-in methods now open the same planner.');
          } else {
            const keepSignedIn = Boolean(invite) || rememberSelected(false);
            clearSocialData();
            provider = 'google';
            credential = result.credential;
            render();
            const remembered = await rememberSession(keepSignedIn);
            if (remembered) recordSignIn(keepSignedIn, provider, googleEmail(result.credential));
            await finishSignIn();
          }
        } catch (error) {
          if (!linking) { credential = ''; clearAccountPlaceLists(); }
          message(error.message);
        }
      },
    });
    const button = document.querySelector('#planner-google');
    if (button) {
      button.replaceChildren();
      google.accounts.id.renderButton(button, { theme: 'outline', size: 'large', text: 'signin_with' });
    }
  } catch (error) {
    const target = document.querySelector('#planner-google');
    if (quietFallback) {
      if (target) target.innerHTML = '<button type="button" data-action="signin">Continue with Google</button>';
      return;
    }
    if (target) target.innerHTML = '<p>Google sign-in is unavailable. Open this page in Safari or Chrome, or try Microsoft.</p><button type="button" data-action="signin">Retry Google</button>';
    message(error.message);
  }
  finally { signingIn = false; }
}

let googleIdentityLoading;
function loadGoogleIdentity() {
  if (window.google?.accounts?.id) return Promise.resolve(window.google.accounts.id);
  if (!googleIdentityLoading) googleIdentityLoading = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    const failed = () => {
      clearTimeout(timer);
      script.remove();
      reject(Error('Google sign-in did not load. Try opening this link in Chrome or Safari.'));
    };
    const timer = setTimeout(failed, 12000);
    script.onerror = failed;
    script.onload = () => {
      clearTimeout(timer);
      if (window.google?.accounts?.id) resolve(window.google.accounts.id);
      else failed();
    };
    document.head.append(script);
  }).finally(() => { googleIdentityLoading = null; });
  return googleIdentityLoading;
}

async function silentMicrosoft(hint, current) {
  const client = await getMicrosoftClient();
  if (!current()) throw Error();
  const account = microsoftAccount(client, hint);
  const request = {scopes: ['openid', 'profile'], ...(account && {account}), ...(hint && {loginHint: hint})};
  let result;
  if (account) {
    try { result = await client.acquireTokenSilent(request); } catch {}
  }
  if (!result?.idToken && current()) result = await client.ssoSilent(request);
  if (!result?.idToken) throw Error();
  return {provider: 'microsoft', credential: result.idToken, hint: microsoftHint(result.account || account, result.idTokenClaims)};
}

async function silentGoogle(hint, current) {
  const id = await loadGoogleIdentity();
  if (!current()) throw Error();
  return new Promise((resolve, reject) => {
    id.initialize({
      client_id: window.POLL_CONFIG.googleClientId, auto_select: true, cancel_on_tap_outside: true,
      use_fedcm_for_prompt: true, ...(hint && {login_hint: hint}),
      callback: result => {
        if (!result?.credential) { reject(Error()); return; }
        resolve({provider: 'google', credential: result.credential, hint: googleEmail(result.credential)});
      },
    });
    id.prompt(moment => {
      if (moment.isNotDisplayed?.() || moment.isSkippedMoment?.() || moment.isDismissedMoment?.()) reject(Error());
    });
  });
}

let checkingInvite = null;
function explicitlySignedOut() {
  try { return Boolean(localStorage.getItem(explicitSignOutKey)); } catch { return false; }
}
async function checkInviteSignIn() {
  const opening = invite;
  checkingInvite = opening;
  const preview = loadInvitation();
  const controller = new AbortController();
  const current = () => !controller.signal.aborted && invite === opening && !credential && !panel.open &&
    !savedSession()?.token && !sessionStorage.getItem(microsoftFlowKey) && !explicitlySignedOut();
  let waitingForProvider = true;
  const acceptingProof = () => waitingForProvider && current();
  const hint = signInHint();
  const microsoft = () => silentMicrosoft(hint?.provider === 'microsoft' && hint.hint, acceptingProof);
  const google = () => silentGoogle(hint?.provider === 'google' && hint.hint, acceptingProof);
  let backupTimer, deadlineTimer;
  async function signIn() {
    let attempts;
    if (hint) {
      const [first, second] = hint.provider === 'microsoft' ? [microsoft, google] : [google, microsoft];
      const preferred = first();
      // Give the remembered account priority. A stalled provider must leave time for the other.
      const headStart = new Promise(resolve => {
        backupTimer = setTimeout(resolve, 1500);
        preferred.catch(resolve);
      });
      const backup = headStart.then(() => {
        if (!acceptingProof()) throw Error();
        return second();
      });
      attempts = [preferred, backup];
    } else attempts = [microsoft(), google()];
    const proof = await Promise.any(attempts);
    if (!current()) return false;
    waitingForProvider = false;
    window.google?.accounts?.id?.cancel?.();
    // Keep provider credentials request-scoped until the server accepts them. A late
    // response must never replace a session established through the sign-in panel.
    if (!await rememberSession(true, {...proof, current, signal: controller.signal})) return false;
    recordSignIn(true, proof.provider, proof.hint);
    return true;
  }
  let signedIn = false;
  try {
    const deadline = new Promise(resolve => { deadlineTimer = setTimeout(() => { controller.abort(); resolve(false); }, 3500); });
    signedIn = await Promise.race([signIn().catch(() => false), deadline]);
    // Let a fast public preview identify unavailable or cancelled dates. A slow
    // preview cannot hold up the fallback sheet past the authentication deadline.
    if (!signedIn) await Promise.race([preview, deadline]);
  } finally {
    clearTimeout(deadlineTimer);
    clearTimeout(backupTimer);
    controller.abort();
    if (waitingForProvider) window.google?.accounts?.id?.cancel?.();
    checkingInvite = null;
  }
  if (signedIn) {
    const session = credential;
    try { await finishSignIn(); }
    catch {
      // The session is valid even if the initial dinner list was unavailable.
      if (session === credential && invite === opening) await openInvitation(opening);
    }
    return;
  }
  if (invite === opening && !credential) {
    render();
    if (!panel.open && !invitationPreview?.cancelled && !inviteError) {
      chooseSignIn(true);
      if (!invitationPreview) {
        const title = panel.querySelector('#panel-title');
        await preview;
        if (invite === opening && !credential && panel.open && panel.querySelector('#panel-title') === title &&
            (invitationPreview?.cancelled || inviteError)) panel.close();
      }
    }
  }
}

const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[char]));
const format = (date, options) => new Intl.DateTimeFormat(undefined, options).format(new Date(date));
const dateTime = date => format(date, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const split = text => [...new Set(String(text || '').split(/[,\n]/).map(item => item.trim()).filter(Boolean))];
const maps = (restaurant, location) => 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent([restaurant, location].filter(Boolean).join(' '));
const dinnerState = meal => window.EnkaiDinnerState.derive(meal, { role: meal.organizer ? 'organizer' : 'guest', zone: mealZone(meal) });
const isPolling = meal => ['choosing-date','choosing-restaurant'].includes(dinnerState(meal).stage);
const durationLabel = minutes => minutes % 60 === 0 ? (minutes / 60) + ' hr' : minutes + ' min';
const mealZone = meal => EnkaiTime.mealZone(meal);
// Use the destination zone of the main clock on the card and detail page.
const mealLabel = meal => EnkaiMealName.mealName(meal.selectedTime, mealZone(meal));
const planDisplayTitle = meal => EnkaiMealName.planTitle(meal, mealZone(meal));
function labeledPlanTitle(meal) {
  const name = mealLabel(meal), title = planDisplayTitle(meal);
  return title === name || title.startsWith(name + ' ') ? title : name + ' · ' + title;
}
const mealDateTime = (date, meal) => EnkaiTime.format(date, mealZone(meal));

// Match an explicit cuisine before dish and venue words (e.g. "Thai Noodle Bar").
const dinnerCuisines = [
  ['japanese', 'Japanese', '🍣', '#84545f', /\b(japanese|sushi|ramen|izakaya|omakase|yakitori)\b/],
  ['korean', 'Korean', '🥘', '#875042', /\b(korean|k ?bbq)\b/],
  ['vietnamese', 'Vietnamese', '🍜', '#486c5b', /\b(vietnamese|pho)\b/],
  ['chinese', 'Chinese', '🥟', '#91583c', /\b(chinese|dim sum|dumplings?|noodles?)\b/],
  ['thai', 'Thai', '🍛', '#526a41', /\bthai\b/],
  ['indian', 'Indian', '🍛', '#835b30', /\bindian\b/],
  ['italian', 'Italian', '🍝', '#76603e', /\b(italian|pizzas?|pizzeria|pasta|osteria|trattoria)\b/],
  ['mexican', 'Mexican', '🌮', '#86533e', /\b(mexican|taqueria|tacos?)\b/],
  ['french', 'French', '🥐', '#6d5871', /\b(french|bistro|brasserie)\b/],
  ['vegetarian', 'Vegetarian', '🥗', '#526b47', /\b(vegetarian|vegan)\b/],
  ['mediterranean', 'Mediterranean', '🫒', '#586d56', /\b(mediterranean|greek|middle eastern)\b/],
  ['steakhouse', 'Steakhouse', '🥩', '#744c40', /\b(steakhouse|grill|churrasco|bbq|barbecue)\b/],
  ['seafood', 'Seafood', '🦪', '#426a74', /\b(seafood|oysters?)\b/],
  ['burger', 'Burger', '🍔', '#786039', /\bburgers?\b/],
  ['cafe', 'Café', '☕', '#755a4c', /\b(cafes?|coffee|bakery|brunch)\b/],
  ['bar', 'Bar', '🍸', '#6e5468', /\b(bar|pub|wine|cocktails?)\b/],
].map(([key, label, emoji, color, keywords]) => ({tile: {key, label, emoji, color}, keywords}));
const namedCuisine = /\b(japanese|korean|vietnamese|chinese|thai|indian|italian|mexican|french|mediterranean|greek|middle eastern)\b/;
const homeCuisine = {key: 'home', label: 'Home', emoji: '🏡', color: '#796048'};
const defaultCuisine = {key: 'dinner', label: 'Dining', emoji: '🍽', color: '#655653'};

function photoRestaurant(meal) {
  return meal.restaurant || meal.photoRestaurant || meal.restaurants?.[0] || '';
}
function photoLocation(meal) {
  const location = meal.location?.trim();
  if (location) return location;
  if (meal.photoGuideId) return window.ENKAI_VENUES?.find(v => v.id === meal.photoGuideId)?.location || '';
  const zone = meal.timeZone || '';
  return zone.includes('/') && !zone.startsWith('Etc/') ? zone.split('/').pop().replaceAll('_', ' ') : '';
}
function cuisineFor(meal, venue) {
  const restaurant = photoRestaurant(meal).trim();
  if (!restaurant) {
    const home = /\b(home|potluck|cook(?:ing|out)?|my place|backyard)\b/i;
    return home.test([meal.title, meal.location].join(' ')) ? homeCuisine : defaultCuisine;
  }
  for (const value of [venue?.cuisine, restaurant]) {
    if (!value) continue;
    const text = String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[-_]/g, ' ');
    const words = text.match(namedCuisine)?.[0] || text;
    const match = dinnerCuisines.find(entry => entry.keywords.test(words));
    if (match) return match.tile;
  }
  return defaultCuisine;
}

function dinnerWhenParts(meal, weekday = 'short') {
  const instant = new Date(meal.selectedTime);
  if (!meal.selectedTime || !Number.isFinite(instant.getTime())) {
    return {date: 'Date to be decided', time: '', full: 'Date to be decided'};
  }
  const timeZone = mealZone(meal);
  const date = instant.toLocaleDateString('en-US', {timeZone, weekday, month: 'short', day: 'numeric'});
  const time = instant.toLocaleTimeString('en-US', {timeZone, hour: 'numeric', minute: '2-digit'});
  return {date, time, full: date + ' · ' + time};
}

function goingSummary(meal) {
  if (meal.dashboardGuests) return meal.dashboardGuests;
  const avatars = [];
  if (!meal.hostRemoved) {
    const host = String(meal.hostName || '').trim();
    const name = !host || host === 'Your host' ? 'Your host' : host.split(/\s+/)[0];
    avatars.push({name, handle: meal.hostProfile, status: 'Host'});
  }
  const responses = finalPlan(meal) ? meal.attendanceResponses || [] : [];
  for (const response of responses) {
    if (response.attendance === 'going' && !response.needsReconfirmation) {
      avatars.push({name: response.name || 'Guest', handle: response.profileHandle, status: 'Going'});
    }
  }
  const going = avatars.length;
  if (meal.organizer && !meal.hostRemoved) {
    // Planned names have no account identity. Never infer a profile from a name.
    const planned = new Set((meal.guests || []).filter(name => typeof name === 'string').map(name => name.trim()).filter(Boolean));
    for (const name of planned) avatars.push({name, status: 'Invited'});
  }
  return {going, invited: avatars.length - going, avatars};
}

function dinnerAvatarRow(summary, id) {
  if (!summary.avatars.length) return '';
  const badges = summary.avatars.slice(0, 5).map(({name, handle, status}) =>
    `<span class="dinner-avatar" data-status="${escape(status)}" title="${escape(status)}">${socialPersonLabel(name, handle, {preserveLabel: status === 'Host'})}<span class="dinner-avatar-status">, ${escape(status)}</span></span>`);
  const extra = summary.going + summary.invited - badges.length;
  if (extra) badges.push(`<span class="dinner-avatar-overflow" role="img" aria-label="${extra} more ${extra === 1 ? 'person' : 'people'}">+${extra}</span>`);
  return `<span class="dinner-avatars"${id ? ' id="' + escape(id) + '"' : ''}>${badges.join(' ')}</span>`;
}

function save() {
  try { const { wishes, people, busy } = state; localStorage.setItem(storageKey, JSON.stringify({ wishes, people, busy })); }
  catch { message('This browser could not save your changes.'); }
}
function message(text) {
  const target = panel.open ? panel.querySelector('.dialog-notice') : notice;
  if (!target) return;
  target.textContent = text;
  if (panel.open) target.scrollIntoView({block:'nearest'});
  clearTimeout(noticeTimer);
  if (!panel.open) noticeTimer = setTimeout(() => { target.textContent = ''; }, 6500);
}
function show(title, body, preserveDeviceSheet = false) {
  if (panel.dinnerRefresh) stopDinnerRefresh();
  if (!panel.open || title !== null) panel.heroPhotoView = null;
  globalThis.disconnectDashboardPhotos?.();
  if(typeof notificationScreen!=='undefined'&&title!=='Notifications')notificationScreen=false;
  if (!preserveDeviceSheet) deviceSheet = null;
  // The dinner hero supplies its own labelled heading, close control and notice.
  panel.innerHTML = title === null ? body : `<div class="panel-heading row spread"><h2 id="panel-title">${escape(title)}</h2><button type="button" data-action="close" aria-label="Close">×</button></div><p class="dialog-notice" role="status"></p>${body}`;
  if (!panel.open) panel.showModal();
  panel.scrollTop = 0;
  syncPinnedActionLayout();
  loadSocialProfiles(panel);
}
function statusPill(text) { return `<span class="pill">${escape(text)}</span>`; }

const finalPlan = meal => Boolean(meal.selectedTime && meal.restaurant);
const availabilitySaved = vote => Boolean(vote && (Array.isArray(vote.times) || Array.isArray(vote.restaurants)));
const attendanceLabels = { going: 'Going', maybe: 'Maybe', declined: 'Can’t make it' };
function attendingGuests(meal) {
  const responses = finalPlan(meal) ? meal.attendanceResponses || [] : [];
  return [...new Set([
    ...responses.filter(response => response.attendance === 'going').map(response => response.name),
    ...(meal.organizer && finalPlan(meal) ? meal.attending || [] : []),
  ])];
}

function card(meal, variant = 'row') {
  const dinner = dinnerState(meal);
  const restaurant = meal.restaurant || meal.restaurants?.join(' · ') || 'Restaurant to be decided';
  const name = photoRestaurant(meal);
  const venue = name && guideVenue(name, photoLocation(meal));
  const cuisine = cuisineFor(meal, venue);
  const photo = dashboardDinnerPhoto(meal, venue);
  const summary = goingSummary(meal);
  const area = meal.location?.trim() || (meal.restaurant && venue?.location);
  const when = dinnerWhenParts(meal);
  const fullDate = when.time ? new Date(meal.selectedTime).toLocaleString('en-US', {
    timeZone: mealZone(meal), weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }) : when.full;
  const title = labeledPlanTitle(meal);
  const waiting = state.dashboardStale && !state.dashboardCacheFailed && meal.id === pendingMealId;
  const waitNote = waiting ? mealUpdatingMarkup : '';
  const action = `type="button" data-action="meal" data-id="${escape(meal.id)}"${waiting ? ' aria-busy="true"' : ''}`;
  if (variant === 'next-up') {
    const needsReply = meal.needsReply ?? (dinner.stage === 'rsvp-needed');
    const attention = needsReply ? 'Needs your reply' :
      dinner.nextAction?.id === 'record-reservation' ? dinner.statusLabel : '';
    const guests = `${summary.going} going` + (summary.invited ? ` · ${summary.invited} invited` : '');
    const label = ['Next up', title, fullDate, restaurant, area, attention, guests].filter(Boolean).join(', ');
    const avatarsId = 'next-up-guests-' + meal.id;
    const needsPhoto = !photo && hasLiveDinnerPhoto(meal);
    const whenText = when.time ? `<span>${escape(when.date)} ·</span> <span>${escape(when.time)}</span>` : escape(when.full);
    return `<button ${action} aria-label="${escape(label)}" class="next-up${needsPhoto ? ' no-photo' : ''}"${summary.avatars.length ? ` aria-describedby="${escape(avatarsId)}"` : ''}${needsPhoto || photo?.kind === 'google' ? ' data-live-photo' : ''} style="--cuisine-color:${cuisine.color}">
      <span class="next-up-emoji" aria-hidden="true">${cuisine.emoji}</span>${photo ? nextUpPhotoMarkup(photo, state.dashboardStale) : ''}
      <span class="next-up-copy"><span class="pill">Next up${attention ? ' · ' + escape(attention) : ''}</span>
        <span class="when">${whenText}</span><span class="t">${escape(mealLabel(meal))} · ${escape(restaurant)}</span>
        ${area ? `<span class="s">${escape(area)}</span>` : ''}
        <span class="next-up-guests">${dinnerAvatarRow(summary, avatarsId)}<span>${guests}</span></span></span>${waitNote}</button>`;
  }
  const label = [title, fullDate, restaurant, dinner.statusLabel].join(', ');
  const participation = isPolling(meal)
    ? (summary.invited ? `${summary.invited} invited` : 'Voting open')
    : `${summary.going} going`;
  const areaWords = (area || '').match(/[\p{L}\p{M}\p{N}]+/gu) || [];
  const showCuisine = cuisine.key !== 'dinner' && !areaWords.some(word =>
    word.localeCompare(cuisine.label, 'en', {sensitivity: 'base'}) === 0);
  const descriptor = [showCuisine && cuisine.label, area, participation].filter(Boolean).join(' · ');
  const descriptorId = 'meal-summary-' + escape(meal.id);
  const pollHost = variant === 'poll' && !meal.hostRemoved ? '<span class="s">Hosted by '+
    socialPersonLabel(String(meal.hostName || 'Host').trim().split(/\s+/)[0],meal.hostProfile,{preserveLabel:true})+'</span>' : '';
  return `<button ${action} aria-label="${escape(label)}" class="dash-row"${meal.cancelled ? ' data-cancelled' : ''}${hasLiveDinnerPhoto(meal) ? ' data-live-photo' : ''} aria-describedby="${descriptorId}" style="--cuisine-color:${cuisine.color}">
    <span class="dash-row-thumb" aria-hidden="true">${cuisine.emoji}
      ${photo ? nextUpPhotoMarkup(photo, state.dashboardStale, true) : ''}</span>
    <span class="dash-row-copy"><span class="dash-row-when">${escape(when.full)}</span>
      <span class="t">${escape(title)}</span>
      <span class="s dash-row-descriptor" id="${descriptorId}">${escape(descriptor)}</span>${pollHost}</span>
    ${statusPill(dinner.statusLabel)}${waitNote}</button>`;
}
const mealUpdatingMarkup = '<span class="pill" data-meal-updating>Updating…</span>';
function dashboard() {
  if (!credential) return '';
  if (!state.meals.length) return `${invitationsMarkup()}<section class="card stack first-dinner">
    <h2>Your first date starts here</h2><p>Choose a place or a date, then share your invitation.</p>
    <p>Have an invitation link? <button type="button" data-action="open-invite">Open it</button></p>
    <p>Don't see your dates? If you made them with another sign-in (like Outlook), link that account in Settings → Account to bring them here.</p>
    <button type="button" data-view="settings">Open Settings</button></section>`;

  const now = Date.now();
  const dated = state.meals
    .filter(meal => meal.selectedTime && !meal.cancelled)
    .sort((a, b) => Date.parse(a.selectedTime) - Date.parse(b.selectedTime));
  const upcoming = dated.filter(meal => Date.parse(meal.selectedTime) >= now);
  const next = upcoming.find(meal => meal.restaurant);
  const later = upcoming.filter(meal => meal !== next && !isPolling(meal));
  // Compare civil dates in each dinner's destination zone. UTC calendar arithmetic
  // here counts days only, so DST and the browser's local zone cannot move Sunday.
  const thisWeek = meal => {
    const civilDay = value => {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: mealZone(meal), year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(new Date(value));
      const part = type => Number(parts.find(p => p.type === type).value);
      return Date.UTC(part('year'), part('month') - 1, part('day'));
    };
    const today = civilDay(now);
    const sunday = today + ((7 - new Date(today).getUTCDay()) % 7) * 86400000;
    return civilDay(meal.selectedTime) <= sunday;
  };
  const week = later.filter(thisWeek);
  const future = later.filter(meal => !thisWeek(meal));
  const polling = [...upcoming.filter(isPolling), ...state.meals.filter(meal => !meal.selectedTime && !meal.cancelled)];
  const past = dated.filter(meal => Date.parse(meal.selectedTime) < now).reverse();
  const group = (title, meals) => meals.length
    ? `<section class="meal-group"><h2>${title}</h2><div class="dash-list">${meals.map(card).join('')}</div></section>`
    : '';

  return `${calendarOnboardingMarkup()}<div class="compact-dashboard">${dashboardInvitationsMarkup()}<section class="meal-group next-dinner" aria-label="Next up">
      ${next ? card(next, 'next-up') : '<p class="muted">Your next date will appear here once a time and restaurant are chosen.</p>'}</section>
    ${group('This week', week)}
    ${group('Later', future)}
    ${group('Still planning', polling)}
    ${state.meals.some(meal=>meal.cancelled)?`<details class="meal-group"><summary>Cancelled dates</summary><div class="dash-list">${state.meals.filter(meal=>meal.cancelled).sort((a,b)=>(Date.parse(a.selectedTime)||Infinity)-(Date.parse(b.selectedTime)||Infinity)).map(card).join('')}</div></details>`:''}
    ${past.length ? `<details class="meal-group past-meals"><summary>Past meals</summary><div class="dash-list">${past.map(card).join('')}</div></details>` : ''}</div>`;
}
function dashboardInvitationsMarkup() {
  if (!state.meals.length) return invitationsMarkup();
  return socialData.invitations.length ? '<section class="meal-group invitations"><h2>Invitations</h2><div class="stack">'+socialData.invitations.map(item =>
    `<article class="card row spread"><p>You're invited · ${escape(planDisplayTitle(item))}</p><button type="button" data-action="social-open-invite" data-id="${escape(item.invite)}">Open</button></article>`).join('')+'</div></section>' : '';
}
function paintDashboardInvitations() {
  const markup = dashboardInvitationsMarkup();
  const previous = root.querySelector('.meal-group.invitations');
  if (previous) previous.outerHTML = markup;
  else if (markup) {
    const firstGroup = root.querySelector('.compact-dashboard .next-dinner, .first-dinner');
    firstGroup?.insertAdjacentHTML('beforebegin', markup);
  }
}
function wishlist() {
  if (savedSegment === 'places' && !credential) syncGuideSaves();
  const segments = ['places', 'people'].map(segment =>
    `<label><input type="radio" name="saved-segment" data-saved-segment="${segment}" ${segment === savedSegment ? 'checked' : ''}><span>${segment === 'places' ? 'Places' : 'People'}</span></label>`).join('');
  return `<div class="saved-hub stack"><div class="saved-segments" role="radiogroup" aria-label="My Circle sections">${segments}</div>
    ${savedSegment === 'people' ? savedPeopleMarkup() : privateListsMarkup()}</div>`;
}
const settingsSectionsKey = 'enkai-settings-sections-v1';
const settingsAccountFallback = 'Sign-in details, sign out';
const settingsOpen = new Map();
let lastSettingsSnapshot;
function readSettingsSections() {
  try {
    const snapshot = localStorage.getItem(settingsSectionsKey);
    if (snapshot === lastSettingsSnapshot) return;
    const stored = JSON.parse(snapshot);
    settingsOpen.clear();
    for (const [id, open] of Object.entries(stored || {})) {
      if (typeof open === 'boolean') settingsOpen.set(id, open);
    }
    lastSettingsSnapshot = snapshot;
  } catch { /* Keep in-memory preferences when storage is unavailable. */ }
}

function settingsSection(id, title, icon, summary, body = '') {
  readSettingsSections();
  const open = settingsOpen.get(id) === true;
  return `<section class="card settings-section" data-settings-section="${id}">
    <h2><button type="button" data-action="toggle-settings-section" aria-expanded="${open}" aria-controls="settings-body-${id}">
      <span class="settings-icon" aria-hidden="true">${icon}</span>
      <span class="settings-label"><span>${escape(title)}</span><small data-settings-summary>${escape(summary)}</small></span>
      <span class="settings-chevron" aria-hidden="true"></span>
    </button></h2>
    <div class="stack" id="settings-body-${id}" data-settings-body${open ? '' : ' hidden'}>${body}</div>
  </section>`;
}
function setSettingsSummary(element, text, previous) {
  const summary = element.closest('[data-settings-section]')?.querySelector('[data-settings-summary]');
  if (summary && text && (previous === undefined || summary.textContent === previous)) summary.textContent = text;
}
function toggleSettingsSection(button) {
  const section = button.closest('[data-settings-section]');
  const open = button.getAttribute('aria-expanded') !== 'true';
  section.querySelector('[data-settings-body]').hidden = !open;
  button.setAttribute('aria-expanded', String(open));
  // Merge changes another tab may have made since these headers were drawn.
  readSettingsSections();
  settingsOpen.set(section.dataset.settingsSection, open);
  try {
    const snapshot = JSON.stringify(Object.fromEntries(settingsOpen));
    localStorage.setItem(settingsSectionsKey, snapshot);
    lastSettingsSnapshot = snapshot;
  } catch {}
}
function settingsThemeName() {
  return document.body.dataset.plannerTheme === 'after-hours' ? 'After Hours' : 'Supper Club';
}
function settings() {
  if (!credential) return '';
  return `<div class="stack settings-list" data-settings-view>
    ${settingsSection('account', 'Account', '👤', settingsAccountFallback, `
      <div class="stack" data-account-profile></div><div data-account-info>${accountInfoMarkup()}</div>
      <div class="row"><button data-action="signout">Sign out</button><button type="button" data-action="delete-account">Delete my account</button></div>`)}
    ${settingsSection('appearance', 'Appearance', '🎨', settingsThemeName(), `
      <div class="row"><button data-action="theme" data-id="supper-club">Supper Club</button><button data-action="theme" data-id="after-hours">After Hours</button></div>`)}
    ${settingsSection('calendars', 'Your calendars', '🗓️', calendarSettingsSummary(), calendarSettingsMarkup(true))}
    ${settingsSection('diet', 'Diet & allergies', '🥗', 'Tap to view', dietCardMarkup(true))}
    ${settingsSection('notifications', 'Notifications', '🔔', 'Only inside Enkai: no email or push',
      "<p>Notifications appear only in Enkai. We don't send email or push.</p>")}
    ${settingsSection('planning', 'Planning', '🍽️', 'Preferences, friends & groups, calendar blocks', `
      <div class="row"><button data-action="private-preferences">Planning preferences</button><button data-action="social-home">Friends & groups</button><button data-action="busy">Manual calendar blocks</button></div>
      <small>Manual blocks stay on this device.</small>`)}
    <a href="privacy.html">Privacy &amp; account information</a>
  </div>`;
}
function showDeleteAccount() {
  if (!credential) return;
  show('Delete my account', `<form class="stack" data-form="delete-account">
    <p>This permanently deletes your profile, diet and allergy information, place lists, friend connections, private groups you own, notifications and calendar connections. It signs you out on every device and clears planner drafts and saved places on this device.</p>
    <p>Your past and upcoming hosted dates stay available. Guests will see “The host has removed the app.” They can still RSVP or vote on open dates. You will lose access to host controls. Past answers you gave as a guest are kept anonymously.</p>
    <p>This cannot be undone.</p>
    <label>Type DELETE to confirm<input name="confirmation" required autocomplete="off" spellcheck="false" autocapitalize="characters"></label>
    <div class="row"><button type="button" data-action="close">Keep my account</button><button type="submit" class="delete-account-confirm" disabled>Delete my account</button></div>
    </form>`);
}
function clearDeletedPlannerData() {
  // The signed-out planner can rebuild place lists from old wishes and guide hearts.
  for (const key of [signInHintKey, storageKey, privatePlacesKey, planningPreferencesKey, calendarOnboardingKey,
    'enkai-recent-connections-v1', 'mesa-favorites', 'nocturne-beyond-saved', 'nocturne-ontario-saved']) {
    try { localStorage.removeItem(key); } catch {}
  }
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key?.startsWith(guideImportMarkerPrefix)) localStorage.removeItem(key);
    }
  } catch {}
  try { sessionStorage.removeItem(microsoftFlowKey); } catch {}
  state = structuredClone(blank);
  activeWish = null;
  restaurantReturn = null;
  groupFinderState = null;
  guideBooking = null;
  responseReceipt = '';
  invite = null;
  invitationPreview = null;
  inviteError = '';
  pendingMealId = null;
  calendarOnboardingSeen = false;
  calendarOnboardingActive = false;
  calendarQueueAt = 0;
  nativeCalendarConnection = null;
  const home = new URL('planner.html', location.href);
  home.searchParams.set('theme', document.body.dataset.plannerTheme);
  history.replaceState(null, '', home);
}
async function deleteAccount(form) {
  if (!credential || form.dataset.deletingAccount || form.elements.confirmation.value !== 'DELETE') return;
  if (requestInFlight) { message('A change is still saving. Try again in a moment.'); return; }
  const session = credential;
  requestInFlight = true;
  form.dataset.deletingAccount = 'true';
  const confirm = form.querySelector('[type=submit]');
  const controls = panel.querySelectorAll('button, input');
  for (const control of controls) control.disabled = true;
  confirm.textContent = 'Deleting…';
  try {
    const result = await api('delete-account', {confirm:'DELETE'});
    if (result?.ok !== true) throw Error();
  } catch {
    if (credential === session) message('Couldn’t delete your account. Please try again.');
    return;
  } finally {
    delete form.dataset.deletingAccount;
    requestInFlight = false;
    for (const control of controls) control.disabled = false;
    confirm.disabled = form.elements.confirmation.value !== 'DELETE';
    confirm.textContent = 'Delete my account';
  }
  if (credential !== session) return;
  clearDeletedPlannerData();
  clearSignedInView();
  finishSignOut();
  message('Your Enkai account was deleted.');
}
function render() {
  globalThis.disconnectDashboardPhotos?.(invite || !['dashboard','polls'].includes(view) || !credential || restoringSignIn);
  if (!invite || !invitationPreview || inviteError) root.heroPhotoView = null;
  if(typeof paintNotificationBell==='function')paintNotificationBell();
  if(restoringSignIn) {
    root.innerHTML=`<section class="hero"${invite ? ' data-invite-landing' : ''}><h1>Enkai</h1><p role="status">Opening your planner…</p></section>
      <div class="planner-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>`;
    return;
  }
  if (!credential && view==='settings') view='dashboard';
  writePlannerRoute(true);
  const settingsVisible = view === 'settings' && !invite;
  const mounted = settingsVisible && root.querySelector('[data-settings-view]');
  if (mounted && mounted.session === credential && mounted.epoch === socialEpoch) {
    // Keep the live form controls, their focus, and their pending requests on a redraw.
    setSettingsSummary(mounted.querySelector('[data-settings-section="appearance"]'), settingsThemeName());
    const offer = privateImportMarkup();
    const existing = root.querySelector('[data-place-import]');
    if (existing) existing.outerHTML = offer;
    else if (offer) root.insertAdjacentHTML('beforeend', offer);
    syncPinnedActionLayout();
    return;
  }
  const names={dashboard:'Your dates await',polls:'Needs your attention',wishlist:'My Circle',settings:'Settings',discover:'Find your next table'};
  const compact = credential && !invite && view==='dashboard' && state.meals.length;
  const segmentFocused = document.activeElement?.dataset?.savedSegment;
  const cacheNote = state.dashboardStale && view === 'dashboard' && !invite ?
    `<span data-dashboard-cache-status role="status" aria-live="polite"${state.dashboardCacheFailed ? '' : ' data-updating'}>${state.dashboardCacheFailed ? 'Showing saved dates' : 'Updating…'}</span>` : '';
  root.innerHTML=`<section class="${compact?'compact-hero':'hero'}"${invite ? ' data-invite-landing' : ''}><h1>${invite?'You’re invited':compact?'Your dates':names[view]}</h1>${cacheNote}
    ${!credential&&!invite?'<p class="muted">Good food. Your favourite people. Make a plan together.</p>':''}
    ${view==='dashboard'&&!invite?`<button class="primary" data-action="${credential?'new':'choose-signin'}">${credential?'Set up a date':'Get started'}</button>`:''}
    ${credential&&readPlanDraft()&&view==='dashboard'?'<button data-action="resume-plan">Continue your unfinished plan</button>':''}
  </section>
    ${invite?invitationLanding(checkingInvite === invite):view==='dashboard'?(credential?dashboard():discoverView()):view==='discover'?discoverView():view==='wishlist'?wishlist():view==='settings'?settings():
      '<div class="dash-list">'+(state.meals.filter(isPolling).map(meal=>card(meal,'poll')).join('')||'<p>No open polls yet.</p>')+'</div>'}${privateImportMarkup()}`;
  document.querySelector('[data-view=settings]').hidden=!credential;
  if (segmentFocused) root.querySelector('[data-saved-segment]:checked')?.focus({preventScroll:true});
  document.querySelectorAll('nav [data-view]').forEach(button=>{
    if(button.dataset.view===view) button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
  });
  syncPinnedActionLayout();
  hydrateDashboardMedia(false);
  if (invite && invitationPreview && !inviteError) loadDinnerPhoto(root, {invite});
  if (typeof mountSavedPeople === 'function') mountSavedPeople(root.querySelector('[data-saved-people]'));
  if (settingsVisible) {
    const screen = root.querySelector('[data-settings-view]');
    if (screen) {
      screen.session = credential;
      screen.epoch = socialEpoch;
    }
    loadAccountInfo(root.querySelector('[data-account-info]'));
    plannerProfile.settings(root.querySelector('[data-account-profile]'));
    loadOwnDiet(root.querySelector('[data-own-diet]'));
  }
}
function hydrateDashboardMedia(activateSavedImages = true) {
  if (state.dashboardStale && !invite && (view === 'dashboard' || view === 'polls')) return;
  if (activateSavedImages) {
    for (const image of root.querySelectorAll('[data-dashboard-src]')) {
      image.src = image.dataset.dashboardSrc;
      delete image.dataset.dashboardSrc;
    }
  }
  globalThis.observeDashboardPhotos?.();
  if (typeof loadSocialProfiles === 'function') {
    const dashboard = root.querySelector('.compact-dashboard');
    if (dashboard) {
      const session = credential;
      // Paint the initials first. Profile lookups use the existing session cache.
      window.requestAnimationFrame(() => setTimeout(() => {
        if (dashboard.isConnected && credential === session) loadSocialProfiles(dashboard);
      }, 0));
    } else loadSocialProfiles(root);
  }
}
function paintDashboardCacheStatus() {
  const note = root.querySelector('[data-dashboard-cache-status]');
  if (note) {
    if (!state.dashboardStale) note.remove();
    else {
      note.toggleAttribute('data-updating', !state.dashboardCacheFailed);
      const label = state.dashboardCacheFailed ? 'Showing saved dates' : 'Updating…';
      if (note.textContent !== label) note.textContent = label;
    }
  }
  const cards = [...root.querySelectorAll('[data-action="meal"]')];
  if (panel.open) cards.push(...panel.querySelectorAll('[data-action="meal"]'));
  for (const card of cards) {
    const waitNote = card.querySelector('[data-meal-updating]');
    if (state.dashboardStale && !state.dashboardCacheFailed && card.dataset.id === pendingMealId) {
      if (!waitNote) {
        card.setAttribute('aria-busy', 'true');
        card.insertAdjacentHTML('beforeend', mealUpdatingMarkup);
      }
    } else if (waitNote) {
      waitNote.remove();
      card.removeAttribute('aria-busy');
    }
  }
}
function renderFreshDashboard() {
  const scroller = document.scrollingElement;
  const scrollTop = scroller?.scrollTop, scrollLeft = scroller?.scrollLeft;
  const focused = root.contains(document.activeElement) ? document.activeElement : null;
  const openGroups = new Set([...root.querySelectorAll('details.meal-group[open]')]
    .map(group => group.querySelector('summary').textContent));
  render();
  for (const group of root.querySelectorAll('details.meal-group')) {
    if (openGroups.has(group.querySelector('summary').textContent)) group.open = true;
  }
  if (focused) {
    const replacement = [...root.querySelectorAll('button, summary, a[href]')].find(el =>
      el.tagName === focused.tagName && el.dataset.action === focused.dataset.action &&
      el.dataset.id === focused.dataset.id && el.dataset.view === focused.dataset.view &&
      el.getAttribute('href') === focused.getAttribute('href') &&
      (el.tagName !== 'SUMMARY' || el.textContent === focused.textContent));
    const group = replacement?.closest('details.meal-group');
    if (group && replacement.tagName !== 'SUMMARY') group.open = true;
    (replacement || root.querySelector('.compact-hero .primary, .hero .primary'))?.focus({preventScroll: true});
  }
  if (scroller) {
    scroller.scrollLeft = scrollLeft;
    scroller.scrollTop = scrollTop;
  }
}
function timeZoneSelector(selected = '') {
  const zones = [...new Set([...(selected ? [selected] : []), ...EnkaiTime.zones])];
  return `<details class="zone-setting" ${selected?'':'open'}><summary data-zone-summary>${selected?escape(zoneName(selected))+' time · Change':'Choose the destination time zone'}</summary><label>Destination time zone <select name="timeZone" required>
    <option value="">Choose the restaurant’s time zone</option>
    ${zones.map(zone => `<option value="${escape(zone)}" ${zone === selected ? 'selected' : ''}>${escape(zoneName(zone))} · ${escape(zone.split('/')[0])}</option>`).join('')}
  </select></label></details><small data-destination-time>All times use the destination time zone.</small>`;
}
function timeInput(value = '', name = 'time', removable = true) {
  return `<div class="stack time-option"><div class="row"><label>Destination date and time
    <input type="datetime-local" name="${name}" value="${escape(value)}"></label>
    ${removable ? '<button type="button" data-action="remove-time" aria-label="Remove time">Remove</button>' : ''}</div>
    <label data-occurrence hidden>This time occurs twice <select name="${name}Occurrence"></select></label>
  </div>`;
}
function autofillTimeZone(form) {
  const city=form?.querySelector('[name=location]')?.value || '';
  const zone=form?.querySelector('[name=timeZone]');
  if(!zone || (zone.dataset.manual === 'true' && zone.value))return;
  const guessed=EnkaiTime.guessZone(city) || (!city.trim()?Intl.DateTimeFormat().resolvedOptions().timeZone:'');
  if(guessed&&!Array.from(zone.options).some(option=>option.value===guessed))zone.add(new Option(zoneName(guessed),guessed));
  zone.value=guessed;
  const setting=zone.closest('details');if(setting)setting.open=!guessed;
  updateTimeInputs(form);
}
function updateTimeInputs(form) {
  const zone = form.querySelector('[name=timeZone]')?.value;
  const hint = form.querySelector('[data-destination-time]');
  if (hint) hint.textContent = zone ? 'Times are in ' + zoneName(zone) + ', where you’ll meet.' : 'Enter a city, then confirm its time zone.';
  const summary = form.querySelector('[data-zone-summary]');
  if(summary) summary.textContent = zone ? zoneName(zone)+' time · Change' : 'Choose the destination time zone';
  for (const input of form.querySelectorAll('[name=time], [name=newTime]')) {
    input.disabled = !zone;
    const occurrence = input.closest('.time-option').querySelector('[data-occurrence]');
    occurrence.hidden = true;
    if (!input.value || !zone) continue;
    try {
      const matches = EnkaiTime.candidates(input.value, zone);
      if (matches.length > 1) {
        const select = occurrence.querySelector('select');
        const previous = select.value;
        select.innerHTML = '<option value="">Choose an occurrence</option>' + matches.map((instant, index) =>
          `<option value="${index ? 'later' : 'earlier'}">${index ? 'Second' : 'First'} · ${escape(EnkaiTime.format(instant, zone))}</option>`).join('');
        select.value = previous;
        occurrence.hidden = false;
      }
    } catch { /* Submission reports invalid dates or skipped clock-change times. */ }
  }
  if (form.dataset.form === 'manage') {
    for (const option of form.querySelectorAll('[name=selectedTime] option[value]:not([value=""])')) {
      option.textContent = EnkaiTime.format(option.value, zone || mealZone(activeMeal));
    }
  }
}
function readDestinationTime(input, zone) {
  const occurrence = input.closest('.time-option').querySelector('select').value;
  return EnkaiTime.toInstant(input.value, zone, occurrence);
}
function chooseFlow() {
  show('Set up a date', `<div class="stack flow-choices">
    ${readPlanDraft()?'<button class="primary" data-action="resume-plan">Continue your unfinished plan</button>':''}
    <button data-action="flow" data-id="restaurant"><strong>I know the restaurant</strong><br><small>Pick the place first</small></button>
    <button data-action="flow" data-id="date"><strong>I know the date</strong><br><small>Set a time, then choose a place</small></button>
    <button data-action="flow" data-id="undecided"><strong>Help us decide</strong><br><small>Poll dates first, then restaurants</small></button></div>`);
}
let restaurantReturn = null;

function restaurantPicker(value = '', single = false) {
  return `<fieldset class="stack"><legend>Restaurant choices</legend>
    <button type="button" data-action="browse-restaurants">Search restaurants</button>
    ${fromYourListsMarkup()}
    <div class="restaurant-selected" data-selected-restaurants></div>
    <details ${value?'open':''}><summary>Enter or edit names yourself</summary><label>Restaurant names, one per line <textarea name="restaurants" rows="3" maxlength="450">${escape(value)}</textarea></label></details>
    <input type="hidden" name="venues" value="${escape(JSON.stringify(activeMeal?.venues||[]))}">
    <small>${single?'Choose the restaurant for this date.':'Choose one place, or 2–5 for a poll.'}</small></fieldset>`;
}

function browseRestaurants(guest = false) {
  const input = guest ? null : panel.querySelector('[name=restaurants]');
  const location = panel.querySelector('[name=location]')?.value || activeMeal?.location || '';
  restaurantReturn = { nodes: [...panel.childNodes], scrollTop: panel.scrollTop, input, guest, location, meal: activeMeal, places: [] };
  panel.classList.add('restaurant-browser');
  show('Search restaurants', `<div class="stack">
    <button type="button" data-action="return-restaurants">← Back to meal</button>
    <form class="stack" data-form="restaurant-search">
      <label>City <input type="search" required maxlength="120" data-restaurant-city placeholder="e.g. Toronto" autocomplete="off"></label>
      <label>Food type <input type="search" maxlength="100" data-restaurant-search placeholder="e.g. Sushi or Italian" autocomplete="off"></label>
      <div data-diet-search></div>
      <div class="row" data-cuisine-suggestions aria-label="Cuisine suggestions"></div>
      <div class="row spread"><button type="submit" class="primary">Search</button>
        <label>Sort by <select data-restaurant-sort><option value="match">Best match</option><option value="popular">Popularity</option><option value="rating">Highest rating</option><option value="low">Price: low to high</option><option value="high">Price: high to low</option></select></label>
      </div>
    </form>
    <p class="muted" data-restaurant-count role="status" tabindex="-1"></p>
    <p class="muted" data-photo-notice role="status" hidden></p>
    <div class="stack" data-restaurant-results></div>
    <small translate="no">Google Maps</small>
    <a data-google-search target="_blank" rel="noopener">Search Google Maps ↗</a>
    ${guest ? '<form class="stack" data-form="suggest"><label>Suggest a restaurant by name <input name="suggestion" required maxlength="120"></label><button>Add to shortlist</button></form>' : ''}
    <div class="search-footer"><button type="button" class="primary" data-action="return-restaurants" data-search-done>Done</button></div>
  </div>`);
  const search = panel.querySelector('[data-restaurant-search]');
  if(!guest)mountDietSearch(panel.querySelector('[data-diet-search]'),activeMeal);
  const city = panel.querySelector('[data-restaurant-city]');
  city.value = location;
  updateRestaurantResults(search);
  panel.querySelector('[data-restaurant-count]').textContent = 'Enter a city and select Search.';
  if (matchMedia("(pointer: fine)").matches) city.focus();
}

function closeRestaurantBrowser() {
  const previous = restaurantReturn;
  if (!previous) return;
  stopRestaurantPhotos();
  restaurantReturn = null;
  panel.classList.remove('restaurant-browser');
  panel.replaceChildren(...previous.nodes);
  syncPinnedActionLayout();
  updateSelectedRestaurants();
  persistOpenDraft();
  panel.scrollTop = previous.scrollTop;
  panel.querySelector('[data-action=browse-restaurants], [data-action=suggest-restaurant]')?.focus({ preventScroll: true });
  if (panel.querySelector('.dinner-detail') && activeMeal) startDinnerRefresh(activeMeal);
}

const cuisineSuggestions = ['Sushi','Italian','Japanese','French','Korean','Thai','Chinese','Cantonese','Dim sum','Brazilian','Canadian','Seafood','Barbecue','Mexican','Pizza','Steakhouse'];
const normalizeRestaurantText = value => String(value ?? '').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().trim();

function suggestCuisines(input) {
  const query = normalizeRestaurantText(input.value);
  const matches = query ? cuisineSuggestions.filter(cuisine => {
    const name = normalizeRestaurantText(cuisine);
    return name !== query && name.startsWith(query);
  }) : [];
  panel.querySelector('[data-cuisine-suggestions]').innerHTML = matches.map(cuisine =>
    `<button type="button" data-action="search-cuisine" data-cuisine="${escape(cuisine)}">${escape(cuisine)}</button>`
  ).join('');
}

function compareRestaurantPrices(a, b, direction) {
  const rank = restaurant => restaurant.price?.length ? 0 : /^\$+$/.test(restaurant.priceLevel || '') ? 1 : 2;
  const group = rank(a);
  const difference = group - rank(b);
  if (difference) return difference;
  if (group === 0) return direction * (a.price[0] - b.price[0]);
  if (group === 1) return direction * (a.priceLevel.length - b.priceLevel.length);
  return 0;
}

function updateRestaurantResults(input) {
  const { input: names, guest, meal, location } = restaurantReturn;
  const cityInput = panel.querySelector('[data-restaurant-city]').value.trim();
  const matches = [...restaurantReturn.places];
  const sort = panel.querySelector('[data-restaurant-sort]').value;
  const popularity = r => r.rating * Math.log1p(r.reviewCount || 0) || 0;
  if (sort === 'popular') matches.sort((a,b)=>popularity(b)-popularity(a) || (b.rating || 0)-(a.rating || 0));
  if (sort === 'rating') matches.sort((a,b)=>(b.rating || 0)-(a.rating || 0) || (b.reviewCount || 0)-(a.reviewCount || 0));
  if (sort === 'low' || sort === 'high') matches.sort((a,b)=>compareRestaurantPrices(a,b,sort==='low'?1:-1));
  const selected = new Set([...(meal?.restaurants || []), ...(names?.value.split('\n') || [])].map(name=>name.trim().toLowerCase()).filter(Boolean));
  const card = (name, r) => {
    const address = r.address;
    const added = selected.has(name.toLowerCase());
    const preview = r ? [r.cuisine, r.rating ? '★ '+r.rating+(r.reviewCount?' ('+r.reviewCount.toLocaleString()+' reviews)':'') : '', r.priceLevel || 'Price not listed'].filter(Boolean).join(' · ') : '';
    const index=restaurantReturn.places.indexOf(r);
    const pickLabel=added?'Added to shortlist':names?.form.dataset.flow==='restaurant'?'Choose this restaurant':'Add to shortlist';
    return `<article class="card venue-result has-thumbnail">
      <div class="restaurant-result-preview"><div data-thumbnail-index="${index}">${restaurantThumbnail(r,index)}</div><div><h3>${escape(name)}</h3><small>${escape(preview)}</small></div></div>
      <div><p>${escape(address)}</p>
      ${r.hours?.length?'<details><summary>Opening hours</summary><small>'+r.hours.map(escape).join('<br>')+'</small></details>':'<small>Check opening hours with the restaurant</small>'}
      <div><a href="${escape(venueMaps(name,{location:r.address||location,venues:r.placeId?[{name,placeId:r.placeId}]:[]}))}" target="_blank" rel="noopener">Reviews & location ↗</a></div>${r.attributions.map(item=>`<small>${escape(item.provider)}</small>`).join('')}</div>
      <button type="button" data-action="pick-restaurant" data-name="${escape(name)}" data-place-index="${index}" data-city="${escape(cityInput)}" aria-label="${pickLabel}: ${escape(name)}" ${added || (guest && meal.suggested) ? 'disabled' : ''}>${pickLabel}</button>${privateSaveControl({name,location:r.address||location,placeId:r.placeId})}</article>`;
  };
  panel.querySelector('[data-restaurant-results]').innerHTML = matches.map(r=>card(r.name,r)).join('');
  panel.querySelector('[data-google-search]').href = maps(input.value.trim() || 'restaurants', cityInput || location);
  const done=panel.querySelector('[data-search-done]');
  if(done) done.textContent=guest?'Back to your response':'Done'+(selected.size?' · '+selected.size+' selected':'');
  observeRestaurantThumbnails();
}

const googlePriceLevels = {
  PRICE_LEVEL_INEXPENSIVE: '$', PRICE_LEVEL_MODERATE: '$$',
  PRICE_LEVEL_EXPENSIVE: '$$$', PRICE_LEVEL_VERY_EXPENSIVE: '$$$$',
};

async function searchGooglePlaces(form) {
  const search = restaurantReturn;
  const city = form.querySelector('[data-restaurant-city]').value.trim();
  const food = form.querySelector('[data-restaurant-search]');
  const summary = panel.querySelector('[data-restaurant-count]');
  const button = form.querySelector('[type=submit]');
  if (!city || button.disabled) return;
  button.disabled = true;
  search.places = [];
  updateRestaurantResults(food);
  summary.textContent = 'Searching Google Maps…';
  try {
    const dietPayload=await dietSearchPayload(form);
    if(search!==restaurantReturn||!panel.open)return;
    const places = await api('places', { city, food: food.value.trim(), ...dietPayload });
    if (search !== restaurantReturn) return;
    search.places = places.filter(place=>place.displayName?.text).map(place=>({
      name: place.displayName.text, cuisine: place.primaryTypeDisplayName?.text,
      placeId:place.id,hours:place.regularOpeningHours?.weekdayDescriptions,
      area: place.formattedAddress, address: place.formattedAddress,
      rating: place.rating, reviewCount: place.userRatingCount,
      priceLevel: googlePriceLevels[place.priceLevel], attributions: place.attributions || [],
    }));
    updateRestaurantResults(food);
    summary.textContent = search.places.length ? `${search.places.length} Google Maps ${search.places.length===1?'result':'results'} in ${city}.` : `No results in ${city}. Try another food type.`;
  } catch (error) {
    summary.textContent = error.message;
  } finally {
    button.disabled = false;
    if (search === restaurantReturn) {
      summary.focus({ preventScroll: true });
      summary.scrollIntoView?.({ block: 'start' });
    }
  }
}

async function suggestRestaurant(name, placeId) {
  const meal = restaurantReturn?.meal;
  if (!meal || requestInFlight) return;
  requestInFlight = true;
  try {
    persistOpenDraft();
    await api('suggest', { id: meal.id, restaurant: name.trim(), ...(placeId?{placeId}:{}) });
    await refresh();
    const updated = state.meals.find(item=>item.id===meal.id);
    closeRestaurantBrowser();
    mealDetails(updated);
    message('Restaurant added to the poll. You can now vote for it.');
  } catch(error) { message(error.message); }
  finally { requestInFlight = false; }
}
function mealForm(wish, flow = 'restaurant') { openPlan(wish, flow); }

function hasConflict(time, duration) {
  const start = +new Date(time);
  const end = start + duration * 60000;
  return state.busy.some(block => start < +new Date(block.end) && end > +new Date(block.start));
}
function choices(values, name, selected, label) {
  return values.map(value=>`<label class="option"><input type="checkbox" name="${name}" value="${escape(value)}" ${selected.includes(value)?'checked':''}><span>${label(value)}</span></label>`).join('') || '<p class="muted">No options yet.</p>';
}
function mealPlanDetails(meal) {
  const details={...meal};
  for (const key of ['id','version','invite','myVote','responses','organizer','hostProfile','joinedCount','hasOtherResponses','restaurantTallies','photoRestaurant','attendanceResponses','calendarSync','myCalendar','suggested','agentResult','targets','groups','connections','invitations']) delete details[key];
  return details;
}
const agentConversations = new Map();
const agentScopeLabels = { 'next-week':'next week', weekends:'on weekends', weeknights:'on weeknights', skip:'after skipping this time' };
function agentPreferencePreview(text) {
  if(typeof EnkaiTimePreferences==='undefined')return '';
  const parsed=EnkaiTimePreferences.parse(text);
  return (parsed.error?'<p>'+escape(parsed.error)+'</p>':'')+
    parsed.constraints.map((c,i)=>'<button type="button" data-action="agent-remove-chip" data-id="'+i+'" aria-label="Remove '+escape(c.label)+'">'+escape(c.label)+' &times;</button>').join('')+
    parsed.unknown.map(f=>'<p>Didn\'t understand: '+escape(f)+'</p>').join('');
}
function agentHistoryMarkup(meal, thread) {
  return (thread.tries||[]).slice(0,20).map(t=>'<article class="stack"><p>'+escape(t.createdAt)+' | '+escape(agentScopeLabels[t.request?.scope] ? 'Try '+agentScopeLabels[t.request.scope] : t.request?.text || 'Find a time')+'</p>'+
    (t.optionsChanged?'<p>Options changed since</p>':'')+
    (t.status==='works'?'<p>'+escape(mealDateTime(t.proposedTime,meal))+'</p><p>Why this time</p><ul>'+(t.reasons||[]).map(r=>'<li>'+escape(r)+'</li>').join('')+'</ul>'+
      '<button type="button" data-action="agent-history-approve" data-id="'+escape(t.id)+'" '+(!t.canApprove||t.optionsChanged||!meal.times.includes(t.proposedTime)||meal.selectedTime?'disabled':'')+'>Approve this time</button>':
      '<p>'+(t.status==='checking'?'Checking...':'No time found yet')+'</p>')+'</article>').join('');
}
function agentCard(meal, dinner) {
  if(!meal.organizer||meal.cancelled||meal.selectedTime)return '';
  const thread=agentConversations.get(meal.id)||{}, result=agentChecks.get(meal.id)||dinner.agentResult;
  const status=result?.status, works=status==='works'&&meal.times.includes(result.proposedTime);
  const text=status==='checking'?'Checking...':status==='waiting'?'Waiting for more guests to join before Enkai can check.':
    works?'A time works':status==='none'?'No time found yet':status==='no_match'?(result.scope?'You have no options '+agentScopeLabels[result.scope]:'None of your options match these preferences'):
    status==='agent_limit'?'Enkai has checked enough for today. Try again tomorrow.':
    status==='error'?"Couldn't check right now. Try again.":'Enkai can privately check which time works for the group.';
  const editable=dinner.stage==='choosing-date', preferenceText=thread.preferenceDraft??thread.preferences?.text??'';
  return '<section class="card stack" data-agent-card aria-label="Find a time"><h3>Find a time</h3>'+
    (editable?'<form class="stack" data-form="agent-preferences"><label>Time preferences<textarea name="timePreferences" maxlength="200" placeholder="weeknights after 7, no Mondays">'+escape(preferenceText)+'</textarea></label><div data-preference-preview>'+agentPreferencePreview(preferenceText)+'</div><div class="row"><button type="submit">Save time preferences</button><button type="button" data-action="agent-clear-preferences">Clear preferences</button></div></form><p role="status">'+escape(thread.awaitingAnswers?'Guests need to answer the new times first.':text)+'</p>'+
    (status==='no_match'&&result.scope?'<button type="button" data-action="agent-add-times" data-id="'+escape(result.scope)+'">'+(result.scope==='next-week'?'Add times for next week':result.scope==='weekends'?'Add times for weekends':result.scope==='weeknights'?'Add times for weeknights':'Add other times')+'</button>':'')+
    (works?'<p>'+escape(mealDateTime(result.proposedTime,meal))+'</p><button type="button" data-action="agent-approve">Approve this time</button>':'')+
    '<div class="row"><button type="button" data-action="agent-check" '+(status==='checking'?'disabled':'')+'>'+(status==='checking'?'Checking...':status?'Check again':'Find a time')+'</button>'+
    ['next-week','weekends','weeknights'].map(scope=>'<button type="button" data-action="agent-quick" data-id="'+scope+'" '+(status==='checking'?'disabled':'')+'>Try '+scope.replace('-',' ')+'</button>').join('')+
    (works?'<button type="button" data-action="agent-quick" data-id="skip">Skip this time</button>':'')+'<button type="button" data-action="agent-change-preferences">Change preferences</button></div>':'')+
    (thread.error?'<p role="status">Couldn\'t load Find a time. <button type="button" data-action="agent-reload">Try again</button></p>':'')+
    '<div data-agent-history>'+agentHistoryMarkup(meal,thread)+'</div></section>';
}
async function loadAgentConversation(meal, force=false) {
  if(!meal?.organizer||meal.selectedTime||meal.cancelled||!credential||typeof api!=='function')return;
  const previous=agentConversations.get(meal.id)||{};
  if(previous.loading||(!force&&previous.version===meal.version&&previous.loaded))return;
  const session=credential;
  agentConversations.set(meal.id,{...previous,loading:true});
  try {
    const data=await api('agent-tries',{id:meal.id});
    if(session!==credential)return;
    agentConversations.set(meal.id,{...previous,...data,loading:false,error:false,version:meal.version,loaded:true});
  } catch {
    if(session!==credential)return;
    agentConversations.set(meal.id,{...previous,loading:false,error:true,loaded:true,version:meal.version});
  }
  const card = panel.open && activeMeal?.id === meal.id && panel.querySelector('[data-agent-card]');
  if (card) {
    card.outerHTML = agentCard(activeMeal, dinnerState(activeMeal));
    if (activeMeal.version !== meal.version) loadAgentConversation(activeMeal);
  }
}
async function saveAgentPreferences(text, clear=false) {
  const meal=activeMeal,session=credential;
  if(!meal?.organizer||requestInFlight)return;
  try {
    const data=await api(clear?'agent-preferences-clear':'agent-preferences-set',{id:meal.id,...(clear?{}:{text})});
    if(session!==credential)return;
    agentConversations.set(meal.id,{...data,loaded:true,version:meal.version,
      preferenceDraft:!clear&&text&&!EnkaiTimePreferences.parse(text).constraints.length?text:undefined});
    agentChecks.delete(meal.id);
    await refresh();
    if(activeMeal?.id===meal.id)mealDetails(state.meals.find(m=>m.id===meal.id)||meal);
  } catch {message('Couldn\'t save time preferences. Try again.');}
}
function openAgentOptions(scope) {
  const form=panel.querySelector('[data-form=manage]');
  if(!form||!activeMeal?.organizer)return;
  const editor=form.querySelector('[name=newTime]').closest('details');
  form.closest('details').open=true;editor.open=true;
  let slot=form.querySelector('#time-options');
  if(!slot) {
    editor.insertAdjacentHTML('beforeend','<p>Review these candidate times, then Save plan to replace your options.</p><div id="time-options" class="stack"></div><button type="button" data-action="add-time">Add another time</button>');
    slot=form.querySelector('#time-options');
  }
  const zone=form.querySelector('[name=timeZone]').value;
  const week=EnkaiTimePreferences.week(zone,Date.now(),1), mode=scope==='weekends'?'weekends':'weeknights';
  fillWizardTimes(form,mode,{start:'19:00',count:mode==='weekends'?3:4,weekStart:week.start,weekEnd:week.end});
  form.dataset.agentOptions='true';slot.scrollIntoView({block:'center'});
}
async function approveAgentHistory(id, trigger) {
  const meal=activeMeal,session=credential;
  if(!meal?.organizer||requestInFlight)return;
  trigger.disabled=true;
  try {
    const data=await api('agent-try-select',{id:meal.id,tryId:id});
    if(session!==credential)return;
    meal.agentResult=data.agentResult;
    // Reuse the existing refresh/revision checked agent-approve path.
    await approveAgentTime(trigger);
  } catch {message('This time is unavailable.');}
  finally {trigger.disabled=false;}
}
async function checkAgentTime(scope) {
  const meal=activeMeal,session=credential;
  if(!meal?.organizer||meal.selectedTime||meal.cancelled||requestInFlight||agentChecks.get(meal.id)?.status==='checking')return;
  persistOpenDraft();
  agentChecks.set(meal.id,{status:'checking'});
  mealDetails(meal);
  try {
    const input=panel.querySelector?.('[name=timePreferences]'), threadBefore=agentConversations.get(meal.id);
    if(input && (threadBefore?.loaded||input.value) && input.value!==(threadBefore?.preferences?.text||'')) {
      const saved=await api(input.value?'agent-preferences-set':'agent-preferences-clear',{id:meal.id,...(input.value?{text:input.value}:{})});
      if(session!==credential)return;
      agentConversations.set(meal.id,{...threadBefore,...saved,loaded:true,version:meal.version,
        preferenceDraft:input.value&&!EnkaiTimePreferences.parse(input.value).constraints.length?input.value:undefined});
    }
    const result=await api('agent-check',{id:meal.id,...(scope?{scope}:{}),...(scope==='skip'?{skip:meal.agentResult?.proposedTime}:{})});
    if(session!==credential)return;
    if(result.error)throw Error(result.error);
    // Read back the current projection; a concurrent edit may invalidate this run.
    await refresh();
    agentChecks.delete(meal.id);
    if(['waiting','no_match'].includes(result.agentResult?.status))agentChecks.set(meal.id,result.agentResult);
    const thread=agentConversations.get(meal.id);if(thread)delete thread.awaitingAnswers;
    await loadAgentConversation(meal,true);
  } catch(error) {
    if(session!==credential)return;
    agentChecks.delete(meal.id);
    if(error.message==='stale') {
      try {await refresh();} catch {agentChecks.set(meal.id,{status:'error'});}
      delete meal.agentResult;
      const current=state.meals.find(item=>item.id===meal.id);
      if(current)delete current.agentResult;
    } else agentChecks.set(meal.id,{status:error.message==='agent_limit'?'agent_limit':'error'});
  } finally {
    if(session===credential&&panel.open&&activeMeal?.id===meal.id)mealDetails(state.meals.find(item=>item.id===meal.id)||meal);
  }
}
async function approveAgentTime(trigger) {
  const meal=activeMeal,result=meal?.agentResult,session=credential;
  if(!meal?.organizer||meal.selectedTime||meal.cancelled||result?.status!=='works'||requestInFlight)return;
  persistOpenDraft();
  requestInFlight=true;
  if(trigger)trigger.disabled=true;
  try {
    await refresh();
    if(session!==credential)return;
    const current=state.meals.find(item=>item.id===meal.id),fresh=current?.agentResult;
    if(!current?.organizer||current.cancelled||current.selectedTime||current.version!==meal.version||fresh?.status!=='works'||
      fresh.proposedTime!==result.proposedTime||fresh.optionsVersion!==result.optionsVersion||fresh.computedAt!==result.computedAt||!current.times.includes(fresh.proposedTime)) {
      if(current){delete current.agentResult;mealDetails(current);}
      return;
    }
    requestInFlight=false;
    await syncMeal('manage',{id:current.id,version:current.version,details:{...mealPlanDetails(current),selectedTime:fresh.proposedTime}},[],trigger,true);
  } catch {message("Couldn't check right now. Try again.");}
  finally {requestInFlight=false;if(trigger)trigger.disabled=false;}
}
function pollTallies(meal, dinner) {
  if(meal.restaurant)return '';
  const rows=dinner.tallies.restaurants;
  if(!rows.length)return '';
  return '<section class="poll-tallies stack" aria-label="Restaurant votes"><h3>Restaurant options</h3>'+rows.map(row=>
    '<div class="vote-row stack"><div class="row spread"><strong>'+escape(row.value)+'</strong><span>'+row.count+' vote'+(row.count===1?'':'s')+'</span></div></div>').join('')+'</section>';
}

function dinnerNext() {
  const action = dinnerState(activeMeal).nextAction;
  if (activeMeal.organizer || activeMeal.cancelled || !action) return;
  if (action.id !== 'respond' && responseReceipt !== activeMeal.id) {
    panel.querySelector('.dinner-hero')?.scrollIntoView({block:'start'});
    return;
  }
  responseReceipt = '';
  mealDetails(activeMeal);
  const form = panel.querySelector('[data-form=respond]');
  form?.scrollIntoView({block:'start'});
  form?.querySelector('input')?.focus({preventScroll:true});
}
function dinnerNextMarkup(meal, dinner, formRendered, receiptRendered) {
  if (meal.cancelled) return '';
  let label, action;
  if (meal.organizer) {
    label = 'Share invitation';
    action = 'share';
  } else {
    if (!dinner.nextAction || formRendered) return '';
    label = receiptRendered ? 'Change my response' : dinner.nextAction.label;
    action = 'dinner-next';
  }
  return '<section class="dinner-next-step dinner-action pinned-action" aria-label="Your next step">'+
    '<button type="button" class="primary" data-action="'+action+'">'+escape(label)+'</button>'+
    (meal.organizer ? `<button type="button" data-action="cancel-dinner">Cancel ${mealLabel(meal).toLowerCase()}</button>` : '')+'</section>';
}
function guardDinnerPrimaryAction(dinner) {
  // The response submit owns the next step while its form is open. Otherwise
  // the next-step button owns it, including when organizer details are expanded.
  const detail=panel.querySelector('.dinner-detail');
  if(!detail)return;
  const owner=(dinner.nextAction?.id==='respond'?detail.querySelector('.guest-response button[type=submit]'):null) ||
    detail.querySelector('[data-action=dinner-next], [data-action=share]');
  for(const button of detail.querySelectorAll('.primary')) {
    if(button!==owner)button.classList.remove('primary');
  }
}
function dinnerHeroTitle(meal) {
  const name = mealLabel(meal);
  const title = labeledPlanTitle(meal);
  const stockTitle = !meal.title || ['Date', 'Dinner', 'Date with friends', 'Dinner with friends',
    ('Date at ' + meal.restaurant).slice(0,100), ('Dinner at ' + meal.restaurant).slice(0,100)].includes(meal.title);
  return stockTitle && meal.restaurant ? name + ' · ' + meal.restaurant : title;
}
function dinnerDateMarkup(meal) {
  const when = dinnerWhenParts(meal, 'long');
  return `<p class="dinner-glance-date" data-dinner-date><span>${escape(when.date)}</span>${when.time ? ' <span>'+escape(when.time)+'</span>' : ''}</p>${calendarDinnerMarkup(meal)}`;
}
function dinnerWhenNotes(meal) {
  const local = localTimeNote(meal);
  return [
    local ? '<div class="dinner-when-note"><small>'+escape(durationLabel(meal.duration))+' · '+escape(destinationLabel(meal))+'</small>'+local+'</div>' : '',
    meal.organizer && meal.selectedTime && hostChoices.get(meal.id)===meal.selectedTime ? '<small>Host choice</small>' : '',
    !meal.timeZone && !meal.hostRemoved ? '<small>Your host needs to confirm the destination time zone for this existing plan.</small>' : '',
  ].join('');
}
function dinnerPlaceMarkup(meal) {
  const venue = meal.venues?.find(v => v.name === meal.restaurant);
  const address = venue?.address || (meal.restaurant && guideVenue(meal.restaurant,meal.location)?.address) || meal.location;
  const save = finalPlan(meal) ? privateSaveControl({name:meal.restaurant,location:meal.location,placeId:venue?.placeId}) : '';
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/></svg>
    <div class="dinner-place-copy"><h3 class="dinner-place-name">${escape(meal.restaurant || 'Restaurant to be decided')}</h3>${address ? '<p>'+escape(address)+'</p>' : ''}</div>
    ${meal.restaurant ? '<div class="dinner-place-links"><a href="'+escape(venueMaps(meal.restaurant,meal))+'" target="_blank" rel="noopener">Directions</a>'+save+'</div>' : ''}`;
}
function detailPhotoMarkup(meal) {
  const name = photoRestaurant(meal);
  const cuisine = cuisineFor(meal, name && guideVenue(name,photoLocation(meal)));
  return `<div class="dinner-detail-photo" style="--cuisine-color:${cuisine.color}"><span class="detail-cuisine-tile" aria-hidden="true">${cuisine.emoji}</span>${dinnerPhotoMarkup(meal, {detail:true})}</div>`;
}
function dinnerResponseMarkup(meal, dinner) {
  if (meal.cancelled || dinner.stage === 'past') return '';
  if (responseReceipt===meal.id && !meal.myVote?.needsReconfirmation) return receiptView(meal, Boolean(meal.organizer));
  return !meal.organizer || isPolling(meal) ? responseForm(meal) : '';
}
function dinnerResponseStatus(meal) {
  if (meal.organizer || meal.cancelled) return '';
  return finalPlan(meal)
    ? 'Your RSVP: '+escape(meal.myVote?.needsReconfirmation?'Please reconfirm':attendanceLabels[meal.myVote?.attendance]||'Not sent yet')
    : 'Availability: '+(availabilitySaved(meal.myVote)?'Saved':'Not sent yet');
}
function cancellationBanner(meal) {
  return meal.cancelled ? `<section class="cancelled-banner stack" role="status"><strong>This ${mealLabel(meal).toLowerCase()} has been cancelled.</strong><button type="button" data-action="copy-cancellation">Copy cancellation message</button></section>` : '';
}
function dinnerDietMarkup(meal, lazy = false) {
  return meal.organizer
    ? '<details class="dinner-diet"><summary aria-expanded="false">Diets &amp; allergies</summary><section class="stack" data-dinner-diets hidden></section></details>'
    : '<details class="dinner-diet"'+(lazy?' data-lazy-diet':'')+'><summary aria-expanded="false">Your diet &amp; allergies</summary>'+dietCardMarkup()+'</details>';
}
function repaintDinnerResponse(detail, previousMeal, meal, previous, current) {
  const response = detail.querySelector('[data-dinner-response]');
  const form = response.querySelector('form');
  const editing = form && (form.dataset.edited || form.contains(document.activeElement));
  response.hidden = Boolean(meal.cancelled || current.stage === 'past');
  const sameRole = previousMeal.organizer === meal.organizer && previousMeal.hostRemoved === meal.hostRemoved;
  const ballot = plan => JSON.stringify([plan.selectedTime || plan.times, plan.restaurant || plan.restaurants,
    plan.timeZone, Boolean(plan.myVote?.needsReconfirmation)]);
  if (editing && sameRole && (response.hidden || ballot(previousMeal) === ballot(meal))) return;

  // An unrelated revision should leave the live radios, focus and expanded conflict notes in place.
  const before = dinnerResponseMarkup({...previousMeal, version:meal.version}, previous);
  const after = dinnerResponseMarkup(meal, current);
  if (before === after) {
    if (form && !editing) form.dataset.version = meal.version;
    return;
  }
  const privacyOpen = response.querySelector('.rsvp-privacy')?.open;
  const calendarNotes = new Map();
  if (form && sameRole && calendarCheckKey(previousMeal) === calendarCheckKey(meal)) {
    for (const note of form.querySelectorAll('[data-calendar-time]')) calendarNotes.set(note.dataset.calendarTime, note);
  }
  detail.querySelector('[data-response-body]').innerHTML = after;
  if (calendarNotes.size) {
    for (const slot of response.querySelectorAll('[data-calendar-time]')) {
      const prior = calendarNotes.get(slot.dataset.calendarTime);
      if (prior) slot.replaceWith(prior);
    }
  }
  const privacy = response.querySelector('.rsvp-privacy');
  if (privacy && privacyOpen) privacy.open = true;
  if (editing && sameRole && !finalPlan(meal)) restoreResponseDraft(meal);
}
function repaintDinnerDetail(previousMeal, meal) {
  if (meal.cancelled || !meal.organizer || meal.hostRemoved) panel.querySelector('dialog.invite-sheet[open]')?.close();
  const detail = panel.querySelector('.dinner-detail');
  if (!detail) return;
  // Compare projected markup, not the live DOM. A loaded profile, checked radio,
  // calendar result, or expanded disclosure can legitimately differ from its HTML.
  function update(selector, before, after) {
    const slot = detail.querySelector(selector);
    if (slot && before !== after) slot.innerHTML = after;
  }
  const previous = dinnerState(previousMeal), current = dinnerState(meal);
  const heading = panel.querySelector('#panel-title');
  const title = dinnerHeroTitle(meal);
  if (heading && heading.textContent !== title) heading.textContent = title;
  const lostHostAccess = previousMeal.organizer && !meal.organizer;
  update('[data-host-removed]', previousMeal.hostRemoved ? 'The host has removed the app.' : '', meal.hostRemoved ? 'The host has removed the app.' : '');
  if (meal.hostRemoved) detail.querySelector('.connection-receipt')?.remove();
  if (lostHostAccess) {
    // Detach every host-only projection before a pending host lookup can paint.
    for (const selector of ['.organizer-details', '.poll-tallies', '[data-agent-card]']) {
      detail.querySelector(selector)?.remove();
    }
    const diets = detail.querySelector('.dinner-diet');
    if (diets) diets.outerHTML = dinnerDietMarkup(meal, true);
  }
  update('.dinner-glance-when', dinnerDateMarkup(previousMeal), dinnerDateMarkup(meal));
  update('.dinner-glance-where', dinnerPlaceMarkup(previousMeal), dinnerPlaceMarkup(meal));
  update('.dinner-when-notes', dinnerWhenNotes(previousMeal), dinnerWhenNotes(meal));
  repaintDinnerRoster(detail, previousMeal, meal);
  update('[data-dinner-status]', statusPill(previous.statusLabel), statusPill(current.statusLabel));
  update('[data-response-status]', dinnerResponseStatus(previousMeal), dinnerResponseStatus(meal));
  update('[data-cancellation]', cancellationBanner(previousMeal), cancellationBanner(meal));
  update('.dinner-footer', dinnerReportButton(previousMeal), dinnerReportButton(meal));
  update('[data-detail-tallies]', previousMeal.organizer ? pollTallies(previousMeal, previous) : '', meal.organizer ? pollTallies(meal,current) : '');
  detail.classList.toggle('is-cancelled', Boolean(meal.cancelled));
  repaintDinnerResponse(detail, previousMeal, meal, previous, current);
  const action = detail.querySelector('[data-detail-action]');
  const next = dinnerNextMarkup(meal,current,Boolean(detail.querySelector('[data-form=respond]')),responseReceipt===meal.id);
  if (action.dinnerAction !== next) {
    action.innerHTML = next;
    action.dinnerAction = next;
  }
  syncPinnedActionLayout();
  const previousName = photoRestaurant(previousMeal), name = photoRestaurant(meal);
  const priorId = previousMeal.venues?.find(v => v.name === previousName)?.placeId;
  const newId = meal.venues?.find(v => v.name === name)?.placeId;
  const changedPlace = name === previousName && priorId !== newId;
  if (changedPlace) {
    // An earlier photo for the same name may predate the first saved ID.
    const {entries} = currentDinnerPhotos();
    if (entries.get(meal.id)?.mapsUrl !== venueMaps(name, meal)) entries.delete(meal.id);
    panel.heroPhotoView = null;
  }
  if (previousName !== name || changedPlace || photoLocation(previousMeal) !== photoLocation(meal)) {
    const hero = detail.querySelector('.dinner-detail-photo');
    const currentSource = hero.querySelector('img')?.getAttribute('src');
    const guide = name && guideVenue(name,photoLocation(meal));
    if (previousName !== name || !guide?.image || currentSource !== guide.image) {
      hero.outerHTML = detailPhotoMarkup(meal);
      loadDinnerPhoto(panel, {id:meal.id});
    }
  }
  update('[data-detail-agent]', agentCard(previousMeal, previous), agentCard(meal, current));
  const edit = detail.querySelector('.organizer-details');
  if (edit && (!meal.organizer || meal.cancelled)) edit.hidden = true;
}
function dinnerManageForm(meal,dinner) {
  const tally = (key, val) => dinner.tallies[key].find(row=>row.value===val)?.count || 0;
  const options = meal.times.map(t=>`<option value="${escape(t)}" ${t===meal.selectedTime?'selected':''}>${escape(mealDateTime(t,meal))}</option>`).join('');
  const restaurants = meal.restaurants.map(r=>`<option value="${escape(r)}" ${r===meal.restaurant?'selected':''}>${escape(r)} · ${tally('restaurants',r)} votes</option>`).join('');
  return `<form class="stack" data-form="manage" data-version="${escape(meal.version)}"><p class="muted">Choose the group’s date and restaurant, then record the reservation separately.</p>
      ${timeZoneSelector(meal.timeZone||EnkaiTime.guessZone(meal.location))}
      <label>Date and time<select name="selectedTime"><option value="">Keep polling</option>${options}</select></label>
      <details><summary>Add or change the time</summary>${timeInput('','newTime',false)}<label class="option"><input type="checkbox" name="useNewTime"><span>Use this time</span></label></details>
      <label>Restaurant<select name="restaurant"><option value="">Decide later</option>${restaurants}</select></label>
      ${dinner.stage==='needs-restaurant-options'?'<button type="button" data-action="group-finder">Find a place</button>':''}
      ${meal.selectedTime&&!meal.restaurant?restaurantPicker():''}
      <label>Restaurant reservation<select name="status">${statuses.map(s=>`<option value="${s}" ${s===meal.status?'selected':''}>${EnkaiDinnerState.reservationLabels[s]}</option>`).join('')}</select></label>
      <small>Enkai doesn’t make restaurant reservations. Update this after contacting the restaurant.</small>
      <label class="option"><input type="checkbox" name="calendarEnabled" ${meal.calendarEnabled?'checked':''}><span>Send and update calendar invitations for this plan</span></label><small>A connected organizer calendar is needed. Changing the time asks guests to confirm again. Turning this off cancels the calendar invitation.</small>
      <details><summary>Additional attendees</summary><label>Names without an app RSVP<input name="attending" maxlength="500" value="${escape(meal.attending.join(', '))}"></label></details>
      <button type="submit">Save plan</button></form>`;
}
function mealDetails(meal) {
  if (meal && state.dashboardStale) {
    if (state.dashboardCacheFailed) message(`Couldn’t load this ${mealLabel(meal).toLowerCase()} right now.`);
    else {
      pendingMealId = meal.id;
      paintDashboardCacheStatus();
    }
    return;
  }
  if (!meal) {
    show('Date unavailable', '<p>We could not find this date. Reopen your invitation or refresh your dashboard.</p>');
    return;
  }
  if (meal.hostRemoved) meal = {...meal, organizer:false};
  activeMeal = meal;
  setMealAddress(meal.id);
  const dinner = dinnerState(meal);
  const responseMarkup = dinnerResponseMarkup(meal,dinner);
  const primary = dinnerNextMarkup(meal,dinner,responseMarkup.includes('data-form="respond"'),responseReceipt===meal.id);
  show(null, `<div class="dinner-detail${meal.cancelled?' is-cancelled':''}">
    <div class="dinner-hero">
      ${detailPhotoMarkup(meal)}
      <button type="button" data-action="close" aria-label="Close"><svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg></button>
      <div class="dinner-hero-copy">
        <h2 id="panel-title">${escape(dinnerHeroTitle(meal))}</h2>
        <div class="dinner-glance-when">${dinnerDateMarkup(meal)}</div>
      </div>
    </div>
    <div class="dinner-sheet">
      <div data-cancellation>${cancellationBanner(meal)}</div>
      <p class="dialog-notice" role="status"></p>
      <section class="dinner-glance-where" aria-label="Where">${dinnerPlaceMarkup(meal)}</section>
      ${dinnerWhoMarkup(meal)}
      <div data-dinner-status>${statusPill(dinner.statusLabel)}</div>
      <div class="dinner-when-notes">${dinnerWhenNotes(meal)}</div>
      <small data-host-removed>${meal.hostRemoved?'The host has removed the app.':''}</small>
      ${socialReceiptMarkup(meal)}
      <div data-detail-agent>${agentCard(meal,dinner)}</div>
      <div data-detail-tallies>${meal.organizer&&!meal.cancelled?pollTallies(meal,dinner):''}</div>
      <div data-dinner-response><small data-response-status>${dinnerResponseStatus(meal)}</small><div data-response-body>${responseMarkup}</div></div>
      ${dinnerDietMarkup(meal)}
      ${meal.organizer&&!meal.cancelled?`<details class="organizer-details"><summary aria-expanded="false">Edit plan</summary>
        ${targetsMarkup(meal)}
        ${dinnerManageForm(meal,dinner)}</details>`:''}
      <footer class="dinner-footer">${dinnerReportButton(meal)}</footer>
    </div>
    <div data-detail-action>${primary}</div>
    </div>`);
  const action = panel.querySelector('[data-detail-action]');
  if (action) action.dinnerAction = primary;
  guardDinnerPrimaryAction(dinner);
  if (meal.organizer && !meal.selectedTime && !meal.cancelled) loadAgentConversation(meal);
  restoreResponseDraft(meal);
  const manageForm=panel.querySelector('[data-form=manage]');
  if(manageForm) updateTimeInputs(manageForm);
  startDinnerRefresh(meal);
  loadDinnerPhoto(panel,{id:meal.id});
  loadDinnerTargets(meal);
  if(meal.organizer)loadDinnerDiets(meal,panel.querySelector('[data-dinner-diets]'));
  else loadOwnDiet(panel.querySelector('[data-own-diet]'));
}

function peopleForm() {
  show('Names on this device', `<form class="stack" data-form="people"><p class="muted">These names stay on this device and are not accounts. Adding them to a plan sends nothing.</p><label>Names, separated by commas <input name="people" maxlength="800" value="${escape(state.people.join(', '))}"></label><button class="primary">Save names</button></form>`);
}
function busyForm() {
  show('Calendar blocks', `<form class="stack" data-form="busy"><p class="muted">Add a block to see how conflicts appear in the time poll.</p>
    ${state.busy.map((b,i)=>`<div class="row spread"><span>${escape(dateTime(b.start))} – ${escape(dateTime(b.end))}</span><button type="button" data-action="busy-remove" data-id="${i}">Remove</button></div>`).join('')}
    <label>Start <input type="datetime-local" name="start" required></label><label>End <input type="datetime-local" name="end" required></label><button class="primary">Add block</button></form>`);
}

onPlannerEvent(panel, 'close',()=>{
  if (!panel.open) {
    panel.heroPhotoView = null;
    if (panel.dinnerRefresh) stopDinnerRefresh();
    globalThis.observeDashboardPhotos?.();
  }
  stopRestaurantPhotos(); restaurantReturn=null; deviceSheet=null; panel.classList.remove('restaurant-browser'); syncPinnedActionLayout();
});
onPlannerEvent(panel, 'input',persistOpenDraft);
onPlannerEvent(panel, 'close',()=>{notificationScreen=false;notificationListRequest++;});
onPlannerEvent(panel, 'change',persistOpenDraft);
onPlannerEvent(panel, 'cancel',()=>persistOpenDraft());
onPlannerEvent(root, 'change', event => {
  const segment = event.target.dataset.savedSegment;
  if (segment === 'places' || segment === 'people') navigatePlanner('wishlist', segment);
});
onPlannerEvent(window, 'popstate',()=>{
  persistOpenDraft();
  ({view, segment: savedSegment} = readPlannerRoute());
  const invitation=new URLSearchParams(location.hash.slice(1)).get('invite');
  if(invitation){openInvitation(invitation);return;}
  invite=null;invitationPreview=null;inviteError='';
  const id=new URLSearchParams(location.hash.slice(1)).get('meal');
  pendingMealId=id;
  activeMeal=null;
  render();
  if (credential && view === 'wishlist' && savedSegment === 'places') loadAccountPlaceLists();
  if(credential&&id) mealDetails(state.meals.find(m=>m.id===id));
  else if(panel.open) panel.close();
});
onPlannerEvent(panel, 'cancel',event=>{ if(panel.querySelector('[data-deleting-account]')){event.preventDefault();return;} if(deviceSheet){event.preventDefault();closeDeviceSheet();return;} if(restaurantReturn){ event.preventDefault(); closeRestaurantBrowser(); } });
onPlannerEvent(panel, 'toggle', event=>{
  const disclosure = event.target;
  if (disclosure.matches('details') && disclosure.closest('.dinner-detail')) {
    disclosure.querySelector(':scope > summary')?.setAttribute('aria-expanded', String(disclosure.open));
  }
  if (disclosure.open && disclosure.hasAttribute('data-lazy-diet')) {
    disclosure.removeAttribute('data-lazy-diet');
    loadOwnDiet(disclosure.querySelector('[data-own-diet]'));
  }
  if (!disclosure.open || !disclosure.matches('.organizer-details') || !activeMeal?.organizer || activeMeal.cancelled) return;
  const form = disclosure.querySelector('[data-form=manage]');
  if (!form || form.dataset.edited || form.dataset.version === String(activeMeal.version)) return;
  // A closed editor may predate a background update. Start a new edit on the
  // current revision, retaining any previously started draft and its original revision.
  form.outerHTML = dinnerManageForm(activeMeal,dinnerState(activeMeal));
  updateTimeInputs(disclosure.querySelector('[data-form=manage]'));
}, true);
onPlannerEvent(panel, 'error', event=>{
  const image = event.target;
  if (image.matches?.('.dinner-detail-photo .dinner-photo img')) image.closest('figure')?.remove();
}, true);
onPlannerEvent(panel, 'input',event=>{
  if (['respond','manage'].includes(event.target.form?.dataset.form)) event.target.form.dataset.edited = 'true';
  if (event.target.form?.dataset.form === 'delete-account') {
    event.target.form.querySelector('[type=submit]').disabled = event.target.value !== 'DELETE';
    return;
  }
  if (event.target.matches('[name=location]')) {
    autofillTimeZone(event.target.form);
  }
  if (event.target.matches('[name=time], [name=newTime]')) updateTimeInputs(event.target.form);
  if(event.target.matches('[name=restaurants]')) updateSelectedRestaurants();

  const search = panel.querySelector('[data-restaurant-search]');
  if (event.target === search) {
    suggestCuisines(search);
    updateRestaurantResults(search);
  } else if (event.target.matches('[data-restaurant-city]')) {
    updateRestaurantResults(search);
  }
  persistOpenDraft();
});
onPlannerEvent(panel, 'change',event=>{
  if(event.target.matches('[data-social-person]'))socialPickerChange(event.target);
  if(event.target.matches('[data-poll-dimension]')) {
    const input=event.target, form=input.form, dimension=input.dataset.pollDimension;
    if(input.checked)for(const other of form.querySelectorAll('[data-poll-dimension="'+dimension+'"]')) {
      if(input.dataset.none==='true' || other.dataset.none==='true')if(other!==input)other.checked=false;
    }
    const error=form.querySelector('[data-poll-error="'+dimension+'"]');if(error)error.textContent='';
    persistOpenDraft();
  }
  if (event.target.matches('[name=timeZone]')) {
    event.target.dataset.manual = event.target.value ? 'true' : 'false';
    updateTimeInputs(event.target.form);
    persistOpenDraft();
  }
  if (event.target.matches('[name=duration]')) syncDurationChips(event.target.form);

  if(event.target.matches('[data-restaurant-sort]')) updateRestaurantResults(panel.querySelector('[data-restaurant-search]'));
  if(!event.target.matches('[name=dateMode]')) return;
  const options = panel.querySelector('#time-options');
  const poll = event.target.value==='poll';
  panel.querySelector('[data-action=add-time]').hidden = !poll;
  while(options.children.length>(poll?8:1)) options.lastElementChild.remove();
  while(poll && options.children.length<2) options.insertAdjacentHTML('beforeend',timeInput());
  updateTimeInputs(options.closest('form'));
});
onPlannerEvent(document, 'click', event=>{
  const button = event.target.closest('button');
  if (!button) return;
  const { action, id, view: tab } = button.dataset;
  if(action==='diet-remove') {saveOwnDiet(button.closest('form'),true);return;}
  if(action==='diet-retry') {loadOwnDiet(button.closest('[data-own-diet]'));return;}
  if (tab) { navigatePlanner(tab); return; }
  if(action?.startsWith('notification')) {notificationAction(action,id,button);return;}
  if(action?.startsWith('social-')) {socialAction(action,id,button);return;}
  if(action?.startsWith('private-')) {try {Promise.resolve(privateAction(action,id,button)).catch(error=>{if(error.message!=='session_changed')message(error.message);});} catch(error){message(error.message);} return;}
  switch(action) {
    case 'toggle-settings-section': toggleSettingsSection(button); break;
    case 'open-invite': openInviteForm(); break;
    case 'close': if (deviceSheet) closeDeviceSheet(); else if (restaurantReturn) closeRestaurantBrowser(); else {persistOpenDraft(); panel.close(); setMealAddress('',true); render();} break;
    case 'retry-invite': loadInvitation(); break;
    case 'theme': applyPlannerTheme(id); render(); break;
    case 'show-restaurant-photo': showRestaurantPhoto(button.dataset.photoIndex); break;
    case 'close-restaurant-photo': document.querySelector('#restaurant-photo-view').close(); break;
    case 'remove-restaurant': {
      const input=panel.querySelector('[name=restaurants]');
      input.value=input.value.split('\n').filter(name=>name.trim()!==button.dataset.name).join('\n');
      updateSelectedRestaurants();persistOpenDraft();break;
    }
    case 'resume-plan': openPlan(null,'restaurant',true); break;
    case 'plan-next': if(validatePlanStep()){wizardStep++;renderWizard();} break;
    case 'plan-back': persistOpenDraft(); if(wizardStep){wizardStep--;renderWizard();}else chooseFlow(); break;
    case 'edit-response': responseReceipt=''; mealDetails(activeMeal); break;
    case 'dinner-next': dinnerNext(); break;
    case 'copy-cancellation': copyCancellationMessage(activeMeal); break;
    case 'new': if (credential) chooseFlow(); else chooseSignIn(); break;
    case 'flow': mealForm(null,id); break;
    case 'search-cuisine': {
      const search = panel.querySelector('[data-restaurant-search]');
      search.value = button.dataset.cuisine;
      suggestCuisines(search);
      updateRestaurantResults(search);
      search.focus();
      break;
    }
    case 'group-finder': openGroupFinder(); break;
    case 'group-pick': saveGroupShortlist('pick', button.dataset.index, button); break;
    case 'group-vote': saveGroupShortlist('vote', undefined, button); break;
    case 'browse-restaurants': browseRestaurants(); break;
    case 'suggest-restaurant': browseRestaurants(true); break;
    case 'return-restaurants': closeRestaurantBrowser(); break;
    case 'pick-restaurant': {
      const { input, guest } = restaurantReturn;
      const picked=restaurantReturn.places[Number(button.dataset.placeIndex)]||restaurantReturn.places.find(r=>r.name===button.dataset.name);
      if (guest) { suggestRestaurant(button.dataset.name,picked?.placeId); break; }
      const names = input.value.split('\n').map(name=>name.trim()).filter(Boolean);
      const limit = input.form.dataset.flow === 'restaurant' ? 1 : 5;
      if (names.length >= limit) { message(limit===1?'One restaurant is already selected.':'You can add up to five restaurants.'); break; }
      input.value = [...names,button.dataset.name].join('\n');
      const venues=input.form.querySelector('[name=venues]');
      if(venues&&picked?.placeId) venues.value=JSON.stringify([...JSON.parse(venues.value||'[]').filter(v=>v.name!==picked.name),{name:picked.name,placeId:picked.placeId}]);
      const destination = input.form.querySelector('[name=location]');
      if (button.dataset.city && destination && (input.form.dataset.flow === 'restaurant' || !destination.value)) {
        destination.value = button.dataset.city.slice(0, 120);
        autofillTimeZone(input.form);
      }
      button.textContent = limit===1?'Restaurant selected':'Added to shortlist';
      button.setAttribute('aria-label',button.textContent+': '+button.dataset.name);
      button.disabled = true;
      persistOpenDraft();
      if(limit===1) closeRestaurantBrowser();
      else updateRestaurantResults(panel.querySelector('[data-restaurant-search]'));
      break;
    }
    case 'choose-signin': chooseSignIn(); break;
    case 'signin': startSignIn(); break;
    case 'microsoft': startMicrosoft(false); break;
    case 'link-microsoft': startMicrosoft(true); break;
    case 'link-google':
      if (window.EnkaiNativeApp?.native || credential === savedSession()?.token) startMicrosoft(true);
      else startSignIn(true);
      break;
    case 'signout':
      signOut(); break;
    case 'delete-account': showDeleteAccount(); break;
    case 'refresh-meal': {
      persistOpenDraft();
      const id = activeMeal.id;
      refresh().then(()=>{ if(panel.open) mealDetails(state.meals.find(meal=>meal.id===id)); }).catch(error=>message(error.message));
      break;
    }
    case 'reload-dinner': {
      refresh().then(()=>mealDetails(state.meals.find(m=>m.id===id))).catch(error=>message(error.message));
      break;
    }
    case 'share': shareInvitation(); break;
    case 'close-share': button.closest('.invite-sheet')?.close(); break;
    case 'agent-quick': checkAgentTime(id); break;
    case 'agent-reload': loadAgentConversation(activeMeal,true); break;
    case 'agent-change-preferences': panel.querySelector('[name=timePreferences]')?.focus(); break;
    case 'agent-clear-preferences': saveAgentPreferences('',true); break;
    case 'agent-add-times': openAgentOptions(id); break;
    case 'agent-history-approve': approveAgentHistory(id,button); break;
    case 'agent-remove-chip': {
      const input=panel.querySelector('[name=timePreferences]');
      const chips=EnkaiTimePreferences.parse(input.value).constraints.filter((_,i)=>i!==Number(id));
      input.value=chips.map(c=>c.label).join(', ');
      panel.querySelector('[data-preference-preview]').innerHTML=agentPreferencePreview(input.value);
      saveAgentPreferences(input.value,!chips.length);
      break;
    }
    case 'agent-check': checkAgentTime(); break;
    case 'agent-approve': approveAgentTime(button); break;
    case 'meal': responseReceipt=''; mealDetails(state.meals.find(m=>m.id===id)); break;
    case 'people': peopleForm(); break;
    case 'busy': busyForm(); break;
    case 'busy-remove': state.busy.splice(Number(id),1); save(); busyForm(); break;
    case 'add-time': {
      const options=document.querySelector('#time-options');
      if(options.children.length>=8) { message('Add up to eight times.'); break; }
      options.insertAdjacentHTML('beforeend',timeInput());
      updateTimeInputs(options.closest('form'));
      options.lastElementChild.querySelector('input').focus();
      break;
    }
    case 'remove-time': {
      const option = button.closest('.time-option');
      if (option.parentElement.children.length > 1) option.remove();
      else { option.querySelector('input').value = ''; updateTimeInputs(option.closest('form')); }
      break;
    }
    case 'wish-new': openDeviceSheet('Add a restaurant', '<form class="stack" data-form="private-add"><p>'+placeStorageCopy()+'</p>'+placeSyncMarkup()+'<label>Restaurant<input name="name" maxlength="120" required></label><label>City or neighbourhood<input name="location" maxlength="120"></label>'+listSelect(lastPlaceList().id)+'<label>Note<textarea name="note" maxlength="'+(credential?200:500)+'"></textarea></label><button class="primary"'+placeWriteDisabled()+'>Save restaurant</button><button type="button" data-action="private-cancel">Cancel</button></form>', {versions:placeLists().lists.map(l=>({id:l.id,version:l.version}))}); break;
  }
});

onPlannerEvent(panel, 'submit',event=>{
  event.preventDefault();
  if(event.target.dataset.form==='delete-account') {deleteAccount(event.target);return;}
  if(event.target.dataset.form==='agent-preferences') {saveAgentPreferences(event.target.querySelector('[name=timePreferences]').value);return;}
  if(event.target.dataset.form==='diet-save') {saveOwnDiet(event.target);return;}
  if(event.target.dataset.form?.startsWith('private-')) {try {Promise.resolve(submitPrivateForm(event.target)).catch(error=>{if(error.message!=='session_changed')message(error.message);});} catch(error){message(error.message);} return;}
  if(event.target.dataset.form==='open-invite') {submitInviteForm(event.target);return;}
  if(event.target.dataset.form?.startsWith('social-')) {submitSocialForm(event.target,event.submitter);return;}
  const form=event.target, data=new FormData(form);
  const value=name=>String(data.get(name)||'').trim();
  const destinationTimeZone = value('timeZone');
  try {
  switch(form.dataset.form) {
    case 'new': {
      const flow = form.dataset.flow;
      if(form.classList.contains('wizard') && wizardStep < form.querySelectorAll('[data-step]').length-1){if(validatePlanStep()){wizardStep++;renderWizard();}return;}
      const pollTime = flow==='undecided' || value('dateMode')==='poll';
      const times=[...new Set(Array.from(form.querySelectorAll('[name=time]')).filter(input=>input.value).map(input=>readDestinationTime(input,destinationTimeZone)))].sort();
      const restaurants=[...new Set(value('restaurants').split('\n').map(name=>name.trim()).filter(Boolean))];
      if(!value('title')) { message('Enter a meal name.'); return; }
      if(pollTime ? times.length<2 || times.length>8 : times.length!==1) {
        message(pollTime?'Add two to eight different times.':'Choose one date and time.'); return;
      }
      if(flow==='restaurant' && restaurants.length!==1) { message('Choose one restaurant.'); return; }
      if(flow==='date' && (restaurants.length>5)) { message('Choose up to five restaurants.'); return; }
      const details={title:value('title'),location:value('location'),timeZone:destinationTimeZone,duration:Number(value('duration')),
        venues:JSON.parse(value('venues')||'[]').filter(v=>restaurants.includes(v.name)),
        times,restaurants,guests:[...new Set([...data.getAll('contacts'),...split(value('guests'))])],
        status:statuses[0],selectedTime:pollTime?'':times[0],restaurant:restaurants.length===1?restaurants[0]:'',attending:[],calendarEnabled:data.has('calendarEnabled')};
      const newContacts = data.has('saveContacts') ? split(value('guests')) : [];
      const targets=planTargets(form);
      if(targets.length>11){message('You can invite up to 11 people.');return;}
      const timePreferences=form.querySelector?.('[name=defaultTimePreferences]')?.value||'';
      syncMeal('create', { details, ...(targets.length?{targets}:{}), ...(timePreferences?{timePreferences}:{}) }, newContacts, event.submitter); return;
    }
    case 'group-search': searchGroupPlaces(form); return;
    case 'restaurant-search': searchGooglePlaces(form); return;
    case 'suggest': suggestRestaurant(value('suggestion')); return;
    case 'respond': {
      if(!validatePollResponse(form,activeMeal))return;
      persistOpenDraft();
      syncMeal('respond', {id:activeMeal.id, version:Number(form.dataset.version)||activeMeal.version,
        calendarAccept:Boolean(finalPlan(activeMeal)&&!activeMeal.organizer&&!activeMeal.hostRemoved),
        ...(!activeMeal.organizer&&finalPlan(activeMeal)?{attendance:value('attendance')}:{}),
        vote:{times:activeMeal.selectedTime?(activeMeal.myVote?.times||[]):data.getAll('times'),
          restaurants:activeMeal.restaurant?(activeMeal.myVote?.restaurants||[]):data.getAll('restaurants')}}, [], event.submitter);
      return;
    }
    case 'rsvp': {
      syncMeal('rsvp', { id: activeMeal.id, attendance: value('attendance') }, [], event.submitter); return;
    }
    case 'vote': {
      if(!validatePollResponse(form,activeMeal))return;
      syncMeal('vote', { id: activeMeal.id, vote: { times: data.getAll('times'), restaurants: data.getAll('restaurants') } }, [], event.submitter); return;
    }
    case 'manage': {
      const newTime=value('newTime');
      const time=newTime?readDestinationTime(form.querySelector('[name=newTime]'),destinationTimeZone):'';
      if (!EnkaiTime.validZone(destinationTimeZone)) { message('Choose the destination time zone.'); return; }
      if (data.has('useNewTime') && !time) { message('Enter the new destination date and time.'); return; }
      const edited=form.dataset.agentOptions==='true'?Array.from(form.querySelectorAll('[name=time]')).filter(i=>i.value).map(i=>readDestinationTime(i,destinationTimeZone)):activeMeal.times;
      const times=[...new Set([...edited,...(time?[time]:[])])].sort();
      if(!times.length||times.length>10) { message('Add one to ten times.'); return; }
      const additions=value('restaurants').split('\n').map(name=>name.trim()).filter(Boolean);
      const restaurants=[...new Set([...activeMeal.restaurants,...additions])];
      if(additions.length && !value('selectedTime')) { message('Choose the date before opening a restaurant poll.'); return; }
      if(additions.length && (restaurants.length>5)) { message('Choose up to five restaurants.'); return; }
      const details=mealPlanDetails({...activeMeal,times,restaurants,timeZone:destinationTimeZone,selectedTime:data.has('useNewTime') && time ? time : value('selectedTime'),restaurant:value('restaurant') || (additions.length && restaurants.length===1 ? restaurants[0] : ''),
        venues:JSON.parse(value('venues')||JSON.stringify(activeMeal.venues||[])).filter(v=>restaurants.includes(v.name)),
        status:value('status'),attending:split(value('attending')),calendarEnabled:data.has('calendarEnabled')});
      syncMeal('manage', { id: activeMeal.id, version: Number(form.dataset.version)||activeMeal.version, details }, [], event.submitter); return;
    }
    case 'people': state.people=split(value('people')); break;
    case 'busy':
      if(!(new Date(value('end'))>new Date(value('start')))) { message('The end must come after the start.'); return; }
      state.busy.push({start:value('start'),end:value('end')}); save(); busyForm(); return;
  }
  save(); panel.close(); render();
  } catch (error) { message(error.message); }
});

async function syncMeal(action, payload, newContacts = [], trigger = null, agentApproved = false) {
  if (requestInFlight) return;
  const defaultTimePreferences=action==='create'?payload.timePreferences:'';
  if(action==='create'){payload={...payload};delete payload.timePreferences;}
  if(action==='manage')payload={...payload,details:mealPlanDetails(payload.details)};
  requestInFlight = true;
  const buttons = [...new Set([...panel.querySelectorAll('[type=submit], form button:not([type]), [data-action=confirm-cancel-dinner], [data-action=group-pick], [data-action=group-vote]'), ...(trigger?[trigger]:[])])];
  const savingLabel=payload.details?.cancelled?'Cancelling…':action==='create'?'Creating invitation…':action==='respond'||action==='vote'?(finalPlan(activeMeal||{})?'Saving RSVP…':'Saving availability…'):action==='rsvp'?'Saving RSVP…':'Saving plan…';
  const restoreButtons=buttons.map(button=>({button,text:button.textContent,disabled:button.disabled,busy:button.getAttribute('aria-busy')}));
  buttons.forEach(button => {button.disabled=true;});
  if(trigger){trigger.textContent=savingLabel;trigger.setAttribute('aria-busy','true');}
  let savedId;
  try {
    const { id } = await api(action, payload);
    savedId=id;
    if(action==='manage') {
      if(typeof agentConversations!=='undefined' && !payload.details.selectedTime &&
        payload.details.times.some(t=>!activeMeal?.times?.includes(t))) {
        agentConversations.set(id,{...(agentConversations.get(id)||{}),awaitingAnswers:true});
      }
      agentChecks.delete(id);
      if(agentApproved||!payload.details.selectedTime)hostChoices.delete(id);
      else if(payload.details.selectedTime!==activeMeal?.selectedTime)hostChoices.set(id,payload.details.selectedTime);
    }
    setMealAddress(id,true);
    if(action==='respond') {sessionStorage.removeItem(responseDraftKey);responseReceipt=id;}
    if(action==='create') {
      sessionStorage.removeItem(planDraftKey);
      if(defaultTimePreferences)await api('agent-preferences-set',{id,text:defaultTimePreferences});
    }
    if (action === 'create') {
      if(payload.details.selectedTime)hostChoices.set(id,payload.details.selectedTime);
      if (newContacts.length) {
        state.people = [...new Set([...state.people,...newContacts])];
        save();
      }
      view = payload.details.selectedTime ? 'dashboard' : 'polls';
    }
    if (action === 'manage' && payload.details.selectedTime) {
      view = 'dashboard';
    }
    await refresh();
    if (panel.open) mealDetails(state.meals.find(meal => meal.id === id));
    message(action === 'respond' ? (finalPlan(activeMeal||{})?'Your RSVP is saved.':'Your availability is saved. RSVP opens once the date and restaurant are set.') : action === 'rsvp' ? 'Your RSVP is saved. Only Going is shown to other guests.' : action === 'vote' ? `Your response is saved. Other guests and your host never see your availability. Enkai processes it to find a time and deletes it after the ${mealLabel(activeMeal || {}).toLowerCase()}.` : 'Meal saved.');
  } catch (error) {
    if(savedId && credential) show('Saved — reconnect to continue','<p>Your changes were saved, but the updated date could not be loaded.</p><button class="primary" data-action="reload-dinner" data-id="'+escape(savedId)+'">Open the saved date</button>');
    message(error.message==='selection_unavailable'?socialSelectionError:error.message);
  }
  finally { requestInFlight = false; restoreButtons.forEach(({button,text,disabled,busy})=>{button.disabled=disabled;if(button===trigger){button.textContent=text;if(busy===null)button.removeAttribute('aria-busy');else button.setAttribute('aria-busy',busy);}}); }
}

function inviteUrl(meal) {
  const base = window.EnkaiNativeApp?.native
    ? 'https://kinhai-collab.github.io/nocturne-sao-paulo/planner.html' : location.href;
  return EnkaiInvites.url(meal,{base,theme:document.body.dataset.plannerTheme,venue:meal.restaurant?guideVenue(meal.restaurant,meal.location):null,previewBase:window.POLL_CONFIG.invitePreviewBase});
}
function invitationMessage(meal) { return EnkaiInvites.message(meal,inviteUrl(meal)); }
function shareInvitation() {
  if (!panel.open || !activeMeal?.organizer || activeMeal.hostRemoved || activeMeal.cancelled || panel.querySelector('.invite-sheet[open]')) return;
  const message = invitationMessage(activeMeal);
  const ios = window.Capacitor?.getPlatform?.() === 'ios' || /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 0);
  const sms = EnkaiInvites.smsInviteHref(message, ios ? 'ios' : 'other');
  const sheet = document.createElement('dialog');
  sheet.className = 'invite-sheet';
  sheet.setAttribute('aria-labelledby', 'invite-sheet-title');
  sheet.innerHTML = `<div class="panel-heading row spread"><h2 id="invite-sheet-title">Share invitation</h2>
    <button type="button" data-action="close-share" aria-label="Close">×</button></div>
    <div class="row invite-channels">
    <a class="button" href="${escape(sms)}">Text message</a>
    <a class="button" href="https://wa.me/?text=${encodeURIComponent(message)}" target="_blank" rel="noopener">WhatsApp</a>
    </div>`;
  sheet.addEventListener('close', () => sheet.remove(), {once:true});
  panel.append(sheet);
  sheet.showModal();
}
function cancellationMessage(meal) {
  return labeledPlanTitle(meal)+' has been cancelled.'+[meal.selectedTime?mealDateTime(meal.selectedTime,meal):'',meal.restaurant,meal.location].filter(Boolean).map(text=>'\n'+text).join('');
}
async function copyCancellationMessage(meal) {
  const content = cancellationMessage(meal);
  try { await navigator.clipboard.writeText(content); message('Cancellation message copied.'); }
  catch { show('Copy cancellation message', `<label>Copy this cancellation message<textarea readonly rows="7">${escape(content)}</textarea></label>`); }
}

onPlannerEvent(panel, 'close', () => {
  if (!panel.open) panel.querySelector('.invite-sheet[open]')?.close();
});
onPlannerEvent(panel, 'input',event=>{
  if(event.target.name==='timePreferences')panel.querySelector('[data-preference-preview]').innerHTML=agentPreferencePreview(event.target.value);
});

async function bootPlannerSignIn() {
  const saved = savedSession()?.token;
  const redirect = sessionStorage.getItem(microsoftFlowKey);
  restoringSignIn = Boolean(saved || redirect);
  const microsoftRedirect = !window.EnkaiNativeApp?.native && redirect;
  if (!restoringSignIn || microsoftRedirect) render();
  try {
    if (microsoftRedirect) return await resumeMicrosoft();
    await restoreSession();
    if (!credential && invite) {
      if (!saved && !redirect && !window.EnkaiNativeApp?.native && !explicitlySignedOut()) await checkInviteSignIn();
      else await loadInvitation();
    } else if (openSignIn && !credential) chooseSignIn();
  } finally {
    if (restoringSignIn && !credential) { restoringSignIn = false; render(); }
    if (window.EnkaiNativeApp?.native) window.EnkaiNativeInvites?.onOpen(openInvitation);
  }
}
const initialSignIn = microsoftResponseFrame ? undefined : bootPlannerSignIn();
