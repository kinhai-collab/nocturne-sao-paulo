'use strict';

let calendarAccount = null;
let calendarStatusAt = 0;
let calendarStatusRequest = 0;
let calendarRefreshing = false;
let calendarQueueAt = 0;
let calendarQueueSession = '';
let nativeCalendarConnection = null;
const calendarChecks = new Map();
const calendarNames = {google:'Google',microsoft:'Outlook'};
const calendarNotice = new URLSearchParams(location.search).get('calendar');
async function queueCalendarRefresh() {
  if (!credential || (calendarQueueAt && (!calendarQueueSession || calendarQueueSession === credential) &&
      Date.now() - calendarQueueAt < 60_000)) return;
  const session = calendarQueueSession = credential;
  calendarQueueAt = Date.now();
  try { await api('calendar-refresh'); }
  catch { if (session === calendarQueueSession) calendarQueueAt = 0; }
}
function calendarNoticeMessage(status) {
  switch (status) {
    case 'connected': return 'Calendar connected.';
    case 'cancelled': return 'Calendar connection cancelled. You can still respond.';
    case 'unavailable': return 'Your calendar provider could not be reached. Try connecting again later in Settings. You can still vote and RSVP.';
    default: return 'Calendar connection was not completed. Try again in Settings.';
  }
}
function connectedCalendars() { return calendarAccount?.connections?.filter(c=>c.status==='connected') || []; }
function calendarSettingsSummary() {
  if (!calendarAccount) return 'Tap to view';
  if (!calendarAccount.connections?.length) return 'Not connected';
  return Object.entries(calendarNames).map(([provider, name]) => {
    const connection = calendarAccount.connections.find(item => item.provider === provider);
    if (!connection) return name + ' not connected';
    return name + (connection.status === 'connected' ? ' connected' : ' needs reconnecting');
  }).join(' · ');
}
function setCalendarAccount(account) {
  const sections = document.querySelectorAll('[data-settings-calendar]');
  const previous = sections.length ? calendarSettingsMarkup(true) : null;
  calendarAccount = account;
  if (!sections.length) return;
  const markup = calendarSettingsMarkup(true);
  for (const section of sections) {
    setSettingsSummary(section, calendarSettingsSummary());
    if (markup !== previous) section.outerHTML = markup;
  }
}
async function loadCalendarStatus(force=false, onLoaded) {
  if(!credential)return;
  if(!force&&Date.now()-calendarStatusAt<60000)return;
  const session = credential;
  const request = ++calendarStatusRequest;
  try {
    const account = await api('calendar-status');
    if (session !== credential || request !== calendarStatusRequest) return;
    setCalendarAccount(account);
    calendarStatusAt = Date.now();
  } catch {
    if (session === credential && request === calendarStatusRequest) setCalendarAccount(null);
    return;
  }
  onLoaded?.();
}
function paintLoadedCalendarStatus() {
  for (const section of document.querySelectorAll('.calendar-settings:not([data-settings-calendar])')) section.outerHTML = calendarSettingsMarkup();
  if (panel.dinnerRefresh && panel.open) paintDinnerCalendarChip(activeMeal);
}
function paintDashboardCalendarOffer() {
  if (state.dashboardStale || invite || view !== 'dashboard' || panel.open ||
      document.querySelector('dialog[open], #planner form') || root.querySelector('.calendar-onboarding')) return;
  const dashboard = root.querySelector('.compact-dashboard');
  if (!dashboard) return;
  const markup = calendarOnboardingMarkup();
  if (markup) dashboard.insertAdjacentHTML('beforebegin', markup);
}
const calendarOnboardingKey = 'enkai-calendar-offer-seen';
let calendarOnboardingActive = false;
let calendarOnboardingSeen = false;
function calendarOnboardingMarkup() {
  if (!credential || state.dashboardStale || !calendarAccount || !state.meals.length || connectedCalendars().length) {calendarOnboardingActive=false;return '';}
  if (!calendarOnboardingActive) {
    if (calendarOnboardingSeen) return '';
    try { if (localStorage.getItem(calendarOnboardingKey)) return ''; } catch {}
    calendarOnboardingActive = true;
    calendarOnboardingSeen = true;
    try { localStorage.setItem(calendarOnboardingKey, '1'); } catch {}
  }
  return '<section class="card stack calendar-onboarding"><h2>Want to connect your calendar?</h2><p>Connecting is optional. Enkai checks free/busy only: it reads only when you\'re busy (event start and end times and your own busy/response status), never event titles, descriptions, locations or other attendees. Only you see your conflicts; conflict details are not saved in the Enkai database.</p><p>Enkai stores your calendar account email, provider identifier, connection status and encrypted refresh credential in private server storage. Disconnect in Settings to remove Enkai’s stored calendar credential; existing calendar events remain. Event identifiers and sync status are stored to manage invitations for your dates.</p><p>Your availability is processed privately to find a time and deleted after the date.</p><div class="row"><button type="button" data-action="calendar-onboarding-connect">Connect calendar</button><button type="button" data-action="calendar-onboarding-dismiss">Not now</button></div><a href="privacy.html">Calendar privacy</a></section>';
}
function dismissCalendarOnboarding() {
  calendarOnboardingActive = false;
  try { localStorage.setItem(calendarOnboardingKey, '1'); } catch {}
  document.querySelectorAll('.calendar-onboarding').forEach(node => node.remove());
  render();
}
function calendarSettingsMarkup(inSettings = false) {
  const start = inSettings ? '<div class="stack calendar-settings" data-settings-calendar>' : '<section class="card stack calendar-settings"><h2>Your calendars</h2>';
  return start+'<p>Check your Google primary calendar and Outlook default calendar for conflicts. You can send and accept calendar invitations for confirmed dates.</p>'+
    '<small>Enkai checks free/busy only: it reads only when you\'re busy (event start and end times and your own busy/response status), never event titles, descriptions, locations or other attendees. Only you see your conflicts. Conflict details are not saved in the Enkai database. Connecting is optional; you can still vote and RSVP without it.</small>'+
    ['google','microsoft'].map(p=>{
      const c=calendarAccount?.connections?.find(c=>c.provider===p),primary=calendarAccount?.preferredProvider===p;
      return '<div class="calendar-provider stack"><strong>'+calendarNames[p]+'</strong>'+(c?'<small>'+escape(c.email)+' · '+(c.status==='connected'?'Connected':'Reconnect needed')+'</small>':'')+
        '<div class="row">'+(!c||c.status!=='connected'?'<button data-action="calendar-connect" data-provider="'+p+'">'+(c?'Reconnect ':'Connect ')+calendarNames[p]+'</button>':'<button data-action="calendar-prefer" data-provider="'+p+'" '+(primary?'disabled':'')+'>'+(primary?'Used for invitations':'Use for invitations')+'</button>')+
        (c?'<button data-action="calendar-disconnect" data-provider="'+p+'">Disconnect</button>':'')+'</div></div>';
    }).join('')+'<small>Enkai uses calendar access to check free/busy times and manage invitations for your dates. You can disconnect here at any time. Existing calendar events stay in your calendar.</small>'+(inSettings?'</div>':'</section>');
}
function showCalendarSettings() {
  persistOpenDraft();
  if (window.EnkaiNativeApp?.native && !panel.open) activeMeal = null;
  show('Connect your calendar','<div class="stack">'+calendarSettingsMarkup()+(activeMeal?'<button data-action="calendar-back">Back to '+mealLabel(activeMeal).toLowerCase()+'</button>':'')+'</div>');
}
async function calendarAuthorizationUrl(request) {
  const {url} = await api('calendar-connect', request);
  const target = new URL(url);
  if (target.protocol !== 'https:' || !['accounts.google.com','login.microsoftonline.com'].includes(target.hostname) ||
      (request.returnTo === 'app' && (target.username || target.password || target.port || target.hash)))
    throw Error('Calendar connection is unavailable.');
  return target.href;
}
async function nativeCalendarReturn(request, attempt) {
  try {
    const url = await calendarAuthorizationUrl({...request, returnTo: 'app'});
    if (attempt.session !== credential || attempt !== nativeCalendarConnection) return;
    return await window.EnkaiNativeApp.authorizeCalendar(url);
  } catch (error) {
    return {status: error?.code === 'cancelled' ? 'cancelled' : 'failed', theme: request.theme, meal: request.id};
  }
}
async function connectCalendar(providerName, trigger) {
  const native = window.EnkaiNativeApp?.native;
  if (native && (!credential || nativeCalendarConnection?.session === credential)) return;
  persistOpenDraft();
  const button = (native && trigger) || panel.querySelector('[data-action="calendar-connect"][data-provider="'+providerName+'"]');
  if (button) button.disabled = true;
  const id = native && !panel.open ? undefined : activeMeal?.id;
  const request = {provider: providerName, theme: document.body.dataset.plannerTheme, id};
  if (!native) {
    try {location.assign(await calendarAuthorizationUrl(request));}
    catch (error) {message(error.message); if (button) button.disabled = false;}
    return;
  }
  const attempt = {session: credential};
  nativeCalendarConnection = attempt;
  try {
    const result = await nativeCalendarReturn(request, attempt);
    if (!result || attempt.session !== credential || attempt !== nativeCalendarConnection) return;
    await loadCalendarStatus(true);
    if (attempt.session !== credential || attempt !== nativeCalendarConnection) return;
    calendarChecks.clear();
    applyPlannerTheme(result.theme);
    if (result.meal) {
      const meal = state.meals.find(meal => meal.id === result.meal);
      if (!meal) {activeMeal = null; setMealAddress(result.meal, true);}
      mealDetails(meal);
    } else navigatePlanner('settings');
    message(calendarNoticeMessage(result.status));
  } finally {
    if (attempt === nativeCalendarConnection) {
      nativeCalendarConnection = null;
      if (button) button.disabled = false;
    }
  }
}
function calendarPollChoices(meal,vote) {
  return meal.times.map(t=>'<div class="calendar-time-option"><label class="option"><input type="checkbox" name="times" data-poll-dimension="times" value="'+escape(t)+'" '+
    ((vote.times || []).includes(t)?'checked':'')+'><span>'+escape(mealDateTime(t,meal))+'</span></label><div data-calendar-time="'+escape(t)+'" class="calendar-check" aria-live="polite">'+
    (hasConflict(t,meal.duration)?'<small class="calendar-warning">⚠ Overlaps a calendar block you added</small>':'')+'</div></div>').join('');
}
function calendarCheckKey(meal) {
  // Attendance updates leave a check valid. Changing the time or length does not.
  return JSON.stringify([meal.id, meal.selectedTime || meal.times, meal.duration, meal.timeZone]);
}
function dinnerCalendarState(meal, result, scheduleChanged) {
  const sync = meal.calendarSync?.status, mine = meal.myCalendar?.status;
  const warn = text => ({tone:'warn', text});
  if (meal.hostRemoved) return warn('Calendar invitations for this ' + mealLabel(meal).toLowerCase() + ' are no longer synced.');
  if (mine === 'reconnect' || (result?.status !== 'checked' && calendarAccount?.connections?.some(c => c.status !== 'connected')))
    return warn('Reconnect your calendar to sync');
  if (result?.status === 'not_connected' || (result?.status !== 'checked' && calendarAccount && !connectedCalendars().length))
    return {tone:'neutral', text:'Calendar not connected'};
  const option = result?.options?.find(o => o.time === meal.selectedTime);
  const count = option?.conflicts?.length || 0;
  if (count) return warn('Conflicts with ' + count + (count === 1 ? ' event' : ' events'));
  if (meal.selectedTime && hasConflict(meal.selectedTime, meal.duration)) return warn('Overlaps a calendar block you added');
  if (sync === 'reconnect_host') return warn('Host needs to reconnect their calendar');
  if (sync === 'retrying') return warn('Calendar sync delayed — will retry');
  if (meal.calendarEnabled && finalPlan(meal)) {
    if (sync !== 'sent' && sync !== 'pending') return warn('Calendar invitation not sent');
    const responses = {accept_in_email:'Accept the invitation in your email', restore_in_email:'Respond to the invitation in Deleted Items',
      needs_confirmation:'Confirm your attendance for this date', changed_in_calendar:'Calendar invitation changed or was removed',
      tentative:'Tentative in your calendar', declined:'Declined in your calendar'};
    if (!meal.organizer && responses[mine]) return warn(responses[mine]);
    if (sync === 'pending' || (!meal.organizer && mine !== 'accepted')) return {tone:'pending', text:'Syncing…'};
  }
  if (result?.status === 'incomplete' || result?.status === 'unavailable') return warn('Calendar could not be checked');
  if (result?.status === 'checked' && option)
    return {tone:'ok', text:meal.calendarEnabled && finalPlan(meal) ? 'On your calendar · No conflicts' : 'No conflicts'};
  if (!meal.selectedTime && result?.status === 'checked') return null;
  if (scheduleChanged && !result) return warn('New time has not been checked');
  return {tone:'pending', text:'Checking calendar…'};
}
function calendarChipContent(meal) {
  if (meal.cancelled) return '';
  const check = calendarChecks.get(calendarCheckKey(meal));
  const watch = panel.dinnerRefresh;
  const result = check?.session === credential ? check?.data : undefined;
  const chip = dinnerCalendarState(meal, result, watch?.opened && watch.checkedSchedule !== calendarCheckKey(meal));
  if (!chip) return '';
  const classes = 'class="dinner-calendar-chip calendar-' + chip.tone + '"';
  const icon = '<svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="5" width="16" height="15" rx="2.5"/><path d="M4 10h16M9 3v4M15 3v4"/>'+
    (chip.tone === 'ok' ? '<path d="m9 15 2 2 4-4"/>' : chip.tone === 'warn' ? '<path d="M12 13v2m0 2v.1"/>' : '')+'</svg>';
  const content = icon + escape(chip.text);
  return chip.tone === 'neutral' ? '<a href="?tab=settings" data-action="calendar-settings" ' + classes + '>' + content + '</a>'
    : '<span ' + classes + '>' + content + '</span>';
}
function calendarDinnerMarkup(meal) {
  return '<span data-calendar-dinner aria-live="polite">' + calendarChipContent(meal) + '</span>';
}
function paintDinnerCalendarChip(meal) {
  const slot = panel.querySelector('[data-calendar-dinner]');
  if (!slot) return;
  const content = calendarChipContent(meal);
  if (slot.calendarContent !== content) {
    slot.innerHTML = content;
    slot.calendarContent = content;
  }
}
function paintCalendarChecks(meal,result) {
  if(!panel.open||!activeMeal||calendarCheckKey(activeMeal)!==calendarCheckKey(meal))return;
  paintDinnerCalendarChip(activeMeal);
  for(const target of panel.querySelectorAll('[data-calendar-time]')) {
    const time=target.dataset.calendarTime,option=result.options?.find(o=>o.time===time),overlaps=option?.conflicts||[];
    const manual=hasConflict(time,meal.duration)?'<small class="calendar-warning">⚠ Overlaps a calendar block you added</small>':'';
    if(overlaps.length) {
      target.innerHTML=manual+'<details class="calendar-conflict"><summary>⚠ '+overlaps.length+' calendar conflict'+(overlaps.length===1?'':'s')+' · View</summary><div class="stack">'+
        overlaps.map(c=>'<p><strong>Busy</strong><br><small>'+escape(EnkaiTime.format(c.start,mealZone(meal)))+' – '+escape(EnkaiTime.format(c.end,mealZone(meal)))+
          ' · '+calendarNames[c.provider]+(c.tentative?' · Tentative':'')+'</small></p>').join('')+'<small>Only you can see this. You can still choose this time.</small></div></details>'+
        (result.status!=='checked'?'<small>Some calendars could not be checked.</small>':'');
    }else if(result.status==='checked'&&option&&connectedCalendars().length)target.innerHTML=manual+'<small class="calendar-clear">✓ No conflicts found in connected calendars</small>';
    else target.innerHTML=manual;
  }
}
async function checkDinnerCalendar(meal,force=false) {
  if(!credential||meal.cancelled)return;
  const key=calendarCheckKey(meal);
  const cached=calendarChecks.get(key);
  if(!force&&cached?.session===credential&&Date.now()-cached.at<60000){paintCalendarChecks(meal,cached.data);return;}
  const session=credential;
  let data;
  try {
    data=await api('calendar-conflicts',{id:meal.id});
  }catch {data={status:'unavailable'};}
  if(session!==credential)return;
  calendarChecks.set(key,{at:Date.now(),session,data});
  paintCalendarChecks(meal,data);
}
function stopDinnerRefresh() {
  const watch = panel.dinnerRefresh;
  if (watch) clearTimeout(watch.timer);
  panel.dinnerRefresh = null;
}
function currentDinnerWatch(watch) {
  return watch === panel.dinnerRefresh && watch.session === credential && panel.open &&
    activeMeal?.id === watch.id && panel.querySelector('.dinner-detail') === watch.detail;
}
function editingDinner() {
  return panel.querySelector('details[open] > form[data-form="manage"]') ||
    document.activeElement?.matches('input, textarea, select, [contenteditable="true"]');
}
function scheduleDinnerRefresh(watch, delay) {
  clearTimeout(watch.timer);
  if (currentDinnerWatch(watch) && !document.hidden)
    watch.timer = setTimeout(() => pollDinner(watch), delay);
}
async function pollDinner(watch) {
  if (!currentDinnerWatch(watch) || document.hidden || watch.loading) return;
  const epoch = watch.epoch;
  const canApply = () => currentDinnerWatch(watch) && !document.hidden && epoch === watch.epoch &&
    !requestInFlight && !editingDinner();
  if (pendingPlannerRequests || !canApply()) {
    scheduleDinnerRefresh(watch, 2000);
    return;
  }
  watch.loading = true;
  try {
    await refresh(true, canApply, meals => {
      const next = meals.find(meal => meal.id === watch.id);
      if (!next) { activeMeal = null; mealDetails(); return; }
      const previous = activeMeal;
      activeMeal = next.hostRemoved ? {...next, organizer:false} : next;
      repaintDinnerDetail(previous, activeMeal);
    });
  } catch { /* Keep the displayed plan available offline. */ }
  finally {
    watch.loading = false;
    scheduleDinnerRefresh(watch, epoch === watch.epoch ? 30_000 : 0);
  }
}
function startDinnerRefresh(meal) {
  stopDinnerRefresh();
  const detail = panel.open && panel.querySelector('.dinner-detail');
  if (!credential || !detail) return;
  const watch = panel.dinnerRefresh = {session:credential, id:meal.id, detail, epoch:0, loading:false};
  if (!document.hidden) openDinnerRefresh(watch);
}
function openDinnerRefresh(watch) {
  if (!lastMealRefresh || Date.now() - lastMealRefresh >= 15_000) pollDinner(watch);
  else scheduleDinnerRefresh(watch, 30_000);
  watch.opened = true;
  watch.checkedSchedule = calendarCheckKey(activeMeal);
  checkDinnerCalendar(activeMeal);
  if (activeMeal.calendarEnabled && !activeMeal.cancelled && !activeMeal.hostRemoved) queueCalendarRefresh();
}
function dinnerRefreshVisibilityChanged() {
  const watch = panel.dinnerRefresh;
  if (!watch) return;
  if (!currentDinnerWatch(watch)) { stopDinnerRefresh(); return; }
  clearTimeout(watch.timer);
  if (document.hidden) watch.epoch++;
  else if (!watch.opened) openDinnerRefresh(watch);
  else pollDinner(watch);
}
async function refreshCalendars(force=false, {calendarOnly=false}={}) {
  if(!credential||calendarRefreshing||requestInFlight||panel.open)return;
  const session=credential;
  calendarRefreshing=true;
  try {
    await loadCalendarStatus(force);
    if(session!==credential||panel.open)return;
    await queueCalendarRefresh();
    // The dashboard's foreground listener owns the throttled dinner reload.
    if(!calendarOnly&&session===credential&&!panel.open)await refresh(true,()=>!panel.open);
  }catch {if(force&&session===credential)message('Could not refresh. Your selections are still here.');}
  finally {calendarRefreshing=false;}
}
document.addEventListener('click',async event=>{
  const button=event.target.closest('button[data-action], a[data-action="calendar-settings"]');if(!button)return;
  const action=button.dataset.action,p=button.dataset.provider;
  if(action==='calendar-onboarding-dismiss')dismissCalendarOnboarding();
  if(action==='calendar-onboarding-connect') {dismissCalendarOnboarding();await loadCalendarStatus();showCalendarSettings();}
  if(action==='calendar-settings') {
    if(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)return;
    event.preventDefault();
    await loadCalendarStatus();showCalendarSettings();
  }
  if(action==='calendar-connect')connectCalendar(p,button);
  if(action==='calendar-back'&&activeMeal)mealDetails(state.meals.find(m=>m.id===activeMeal.id)||activeMeal);
  if(action==='calendar-prefer') {
    try {setCalendarAccount(await api(action,{provider:p}));calendarStatusAt=Date.now();if(panel.open)showCalendarSettings();else render();}catch(error){message(error.message);}
  }
  if(action==='calendar-disconnect')show('Disconnect '+calendarNames[p]+'?', '<div class="stack"><p>Enkai will stop checking this calendar and syncing invitations for your dates. Existing calendar events remain.</p><button data-action="calendar-confirm-disconnect" data-provider="'+p+'">Disconnect calendar</button><button data-action="calendar-settings">Keep connected</button></div>');
  if(action==='calendar-confirm-disconnect') {
    try {setCalendarAccount(await api('calendar-disconnect',{provider:p}));calendarChecks.clear();showCalendarSettings();}catch(error){message(error.message);}
  }
  if(action==='cancel-dinner'&&activeMeal?.organizer) {
    const name = mealLabel(activeMeal).toLowerCase();
    show('Cancel this '+name+'?', '<div class="stack"><p>Guests will see that the '+name+' is cancelled. Any calendar invitation sent through Enkai will be cancelled too.</p><button data-action="confirm-cancel-dinner">Cancel '+name+' &amp; notify guests</button><button data-action="calendar-back">Keep '+name+'</button></div>');
  }
  if(action==='confirm-cancel-dinner'&&activeMeal?.organizer)syncMeal('manage',{id:activeMeal.id,version:activeMeal.version,details:{...activeMeal,cancelled:true}},[],button);
});
// Native browser reload remains available; pull-to-refresh is an additional action.
let calendarTouchStart=null;
document.addEventListener('touchstart',event=>{
  const scrolling=panel.open?panel:document.scrollingElement;
  calendarTouchStart=event.touches.length===1&&scrolling.scrollTop<=0&&!event.target.closest('input,textarea,select,button')?event.touches[0].clientY:null;
},{passive:true});
document.addEventListener('touchend',event=>{
  if(calendarTouchStart!==null&&event.changedTouches[0]?.clientY-calendarTouchStart>100)refreshCalendars(true);
  calendarTouchStart=null;
},{passive:true});
document.addEventListener('visibilitychange',()=>{if(!document.hidden)refreshCalendars(false,{calendarOnly:true});});
window.addEventListener('pageshow',event=>{if(event.persisted)refreshCalendars(false,{calendarOnly:true});});
