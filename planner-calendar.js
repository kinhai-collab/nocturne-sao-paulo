'use strict';

let calendarAccount = null;
let calendarStatusAt = 0;
let calendarStatusRequest = 0;
let calendarRefreshing = false;
let calendarQueueAt = 0;
let nativeCalendarConnection = null;
const calendarChecks = new Map();
const calendarNames = {google:'Google',microsoft:'Outlook'};
const calendarNotice = new URLSearchParams(location.search).get('calendar');
function calendarNoticeMessage(status) {
  switch (status) {
    case 'connected': return 'Calendar connected.';
    case 'cancelled': return 'Calendar connection cancelled. You can still respond.';
    case 'unavailable': return 'Your calendar provider could not be reached. Try connecting again later in Settings. You can still vote and RSVP.';
    default: return 'Calendar connection was not completed. Try again in Settings.';
  }
}
function connectedCalendars() { return calendarAccount?.connections?.filter(c=>c.status==='connected') || []; }
async function loadCalendarStatus(force=false, onLoaded) {
  if(!credential)return;
  if(!force&&Date.now()-calendarStatusAt<60000)return;
  const session = credential;
  const request = ++calendarStatusRequest;
  try {
    const account = await api('calendar-status');
    if (session !== credential || request !== calendarStatusRequest) return;
    calendarAccount = account;
    calendarStatusAt = Date.now();
  } catch {
    if (session === credential && request === calendarStatusRequest) calendarAccount = null;
    return;
  }
  onLoaded?.();
}
function paintLoadedCalendarStatus() {
  for (const section of document.querySelectorAll('.calendar-settings')) section.outerHTML = calendarSettingsMarkup();
  const dinner = panel.open && panel.querySelector('[data-calendar-dinner]');
  if (dinner && activeMeal) {
    dinner.outerHTML = calendarDinnerMarkup(activeMeal);
    const checks = calendarChecks.get(activeMeal.id + ':' + activeMeal.version);
    if (checks) paintCalendarChecks(activeMeal, checks.data);
  }
}
const calendarOnboardingKey = 'enkai-calendar-offer-seen';
let calendarOnboardingActive = false;
let calendarOnboardingSeen = false;
function calendarOnboardingMarkup() {
  if (!credential || !calendarAccount || !state.meals.length || connectedCalendars().length) {calendarOnboardingActive=false;return '';}
  if (!calendarOnboardingActive) {
    if (calendarOnboardingSeen) return '';
    try { if (localStorage.getItem(calendarOnboardingKey)) return ''; } catch {}
    calendarOnboardingActive = true;
    calendarOnboardingSeen = true;
    try { localStorage.setItem(calendarOnboardingKey, '1'); } catch {}
  }
  return '<section class="card stack calendar-onboarding"><h2>Want to connect your calendar?</h2><p>Connecting is optional. Enkai checks free/busy only: it reads only when you\'re busy (event start and end times and your own busy/response status), never event titles, descriptions, locations or other attendees. Only you see your conflicts; conflict details are not saved in the Enkai database.</p><p>Enkai stores your calendar account email, provider identifier, connection status and encrypted refresh credential in private server storage. Disconnect in Settings to remove Enkai’s stored calendar credential; existing calendar events remain. Event identifiers and sync status are stored to manage dinner invitations.</p><p>Your dinner availability is processed privately to find a time and deleted after the dinner.</p><div class="row"><button type="button" data-action="calendar-onboarding-connect">Connect calendar</button><button type="button" data-action="calendar-onboarding-dismiss">Not now</button></div><a href="privacy.html">Calendar privacy</a></section>';
}
function dismissCalendarOnboarding() {
  calendarOnboardingActive = false;
  try { localStorage.setItem(calendarOnboardingKey, '1'); } catch {}
  document.querySelectorAll('.calendar-onboarding').forEach(node => node.remove());
  render();
}
function calendarSettingsMarkup() {
  return '<section class="card stack calendar-settings"><h2>Your calendars</h2><p>Check your Google primary calendar and Outlook default calendar for conflicts. Confirmed dinners can send and accept calendar invitations.</p>'+
    '<small>Enkai checks free/busy only: it reads only when you\'re busy (event start and end times and your own busy/response status), never event titles, descriptions, locations or other attendees. Only you see your conflicts. Conflict details are not saved in the Enkai database. Connecting is optional; you can still vote and RSVP without it.</small>'+
    ['google','microsoft'].map(p=>{
      const c=calendarAccount?.connections?.find(c=>c.provider===p),primary=calendarAccount?.preferredProvider===p;
      return '<div class="calendar-provider stack"><strong>'+calendarNames[p]+'</strong>'+(c?'<small>'+escape(c.email)+' · '+(c.status==='connected'?'Connected':'Reconnect needed')+'</small>':'')+
        '<div class="row">'+(!c||c.status!=='connected'?'<button data-action="calendar-connect" data-provider="'+p+'">'+(c?'Reconnect ':'Connect ')+calendarNames[p]+'</button>':'<button data-action="calendar-prefer" data-provider="'+p+'" '+(primary?'disabled':'')+'>'+(primary?'Used for invitations':'Use for invitations')+'</button>')+
        (c?'<button data-action="calendar-disconnect" data-provider="'+p+'">Disconnect</button>':'')+'</div></div>';
    }).join('')+'<small>Enkai uses calendar access to check free/busy times and manage your dinner invitations. You can disconnect here at any time. Existing calendar events stay in your calendar.</small></section>';
}
function showCalendarSettings() {
  persistOpenDraft();
  if (window.EnkaiNativeApp?.native && !panel.open) activeMeal = null;
  show('Connect your calendar','<div class="stack">'+calendarSettingsMarkup()+(activeMeal?'<button data-action="calendar-back">Back to dinner</button>':'')+'</div>');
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
function calendarDinnerMarkup(meal) {
  if(meal.cancelled)return '';
  const connected=connectedCalendars().length>0;
  const labels={sent:'Calendar invitations sent',pending:'Calendar syncing…',retrying:'Calendar sync delayed — will retry',reconnect_host:'Host needs to reconnect their calendar',cancelled:'Calendar invitation cancelled'};
  const mine={accepted:'Accepted in your calendar',tentative:'Tentative in your calendar',declined:'Declined in your calendar',pending:'Your calendar response is syncing…',reconnect:'Reconnect your calendar to sync',accept_in_email:'Accept the invitation in your email',restore_in_email:'Outlook removed the declined invitation. To change your answer, open the original invitation in Deleted Items and respond, then refresh here.',needs_confirmation:'Confirm your attendance for this date',changed_in_calendar:'Your calendar invitation changed or was removed — review your attendance'};
  const hostConnected=connectedCalendars().length>0;
  let text=meal.cancelled?'This dinner is cancelled.':!finalPlan(meal)?'Calendar invitations wait until the date and restaurant are final.':
    meal.organizer&&!hostConnected?'Calendar invitations need a connected calendar.':labels[meal.calendarSync?.status]||'Calendar invitations are preparing.';
  if(!meal.calendarEnabled&&!meal.calendarSync?.status)text=meal.organizer?'Turn on invitations under Finalize the plan.':'Your host hasn’t enabled calendar invitations.';
  if(finalPlan(meal)&&!meal.cancelled&&meal.calendarSync?.status!=='cancelled'&&!meal.organizer&&meal.myCalendar?.status)text=mine[meal.myCalendar.status]||text;
  if(meal.hostRemoved)text='Calendar invitations for this dinner are no longer synced.';
  return '<section class="calendar-dinner stack" data-calendar-dinner><div class="row spread"><strong>Calendar</strong><button type="button" data-action="calendar-refresh">Refresh</button></div><p role="status">'+escape(text)+'</p><small data-calendar-status role="status">'+(connected?'Calendar connected.':'Calendar not connected. You can still respond.')+'</small>'+
    (!meal.cancelled&&!connectedCalendars().length?'<button type="button" data-action="calendar-settings">Connect calendar</button>':'')+
    (meal.selectedTime&&(meal.organizer||responseReceipt===meal.id)?'<div data-calendar-time="'+escape(meal.selectedTime)+'" class="calendar-check" aria-live="polite"></div>':'')+'</section>';
}
function paintCalendarChecks(meal,result) {
  if(!panel.open||activeMeal?.id!==meal.id)return;
  const summary=panel.querySelector('[data-calendar-status]');
  if(summary)summary.textContent=result.status==='checked'?'Calendar connected. Times checked.':result.status==='not_connected'?'Calendar not connected. You can still respond.':connectedCalendars().length?'Calendar connected. Some times could not be checked.':'Calendar not connected. You can still respond.';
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
  const key=meal.id+':'+meal.version;
  const cached=calendarChecks.get(key);
  if(!force&&cached&&Date.now()-cached.at<60000){paintCalendarChecks(meal,cached.data);return;}
  const session=credential;
  try {
    const data=await api('calendar-conflicts',{id:meal.id});
    if(session!==credential)return;
    calendarChecks.set(key,{at:Date.now(),data});paintCalendarChecks(meal,data);
  }catch {if(session===credential)paintCalendarChecks(meal,{status:'unavailable'});}
}
async function refreshCalendars(force=false, {calendarOnly=false}={}) {
  if(!credential||calendarRefreshing||requestInFlight||(calendarOnly&&panel.open))return;
  const session=credential;
  calendarRefreshing=true;
  const previous=[];
  const markRefreshing=()=>{
    for(const button of document.querySelectorAll('[data-action=calendar-refresh]')) {
      if(previous.some(saved=>saved.button===button))continue;
      previous.push({button,text:button.textContent,disabled:button.disabled});
      button.textContent='Refreshing…';button.disabled=true;button.setAttribute('aria-busy','true');
    }
  };
  markRefreshing();
  const id=panel.open?activeMeal?.id:null;
  const detail=panel.open?panel.querySelector('.dinner-detail'):null;
  // Preserve votes before updating dinner data; never rebuild an open planning form.
  persistOpenDraft();
  try {
    await loadCalendarStatus(force);
    if(session!==credential)return;
    if(force||Date.now()-calendarQueueAt>60000) {
      await api('calendar-refresh');
      if(session!==credential)return;
      calendarQueueAt=Date.now();
    }
    // The dashboard's foreground listener owns the throttled dinner reload.
    if(calendarOnly)return;
    await refresh(true);
    if(session!==credential)return;
    if(id&&detail&&panel.open&&activeMeal?.id===id&&panel.querySelector('.dinner-detail')===detail) {
      const meal=state.meals.find(m=>m.id===id);if(meal){mealDetails(meal);markRefreshing();if(force)await checkDinnerCalendar(meal,true);}
    }
  }catch {if(force&&session===credential)message('Could not refresh. Your selections are still here.');}
  finally {calendarRefreshing=false;previous.forEach(({button,text,disabled})=>{button.textContent=text;button.disabled=disabled;button.removeAttribute('aria-busy');});}
}
document.addEventListener('click',async event=>{
  const button=event.target.closest('button[data-action]');if(!button)return;
  const action=button.dataset.action,p=button.dataset.provider;
  if(action==='calendar-onboarding-dismiss')dismissCalendarOnboarding();
  if(action==='calendar-onboarding-connect') {dismissCalendarOnboarding();await loadCalendarStatus();showCalendarSettings();}
  if(action==='calendar-settings') {await loadCalendarStatus();showCalendarSettings();}
  if(action==='calendar-connect')connectCalendar(p,button);
  if(action==='calendar-back'&&activeMeal)mealDetails(state.meals.find(m=>m.id===activeMeal.id)||activeMeal);
  if(action==='calendar-refresh')refreshCalendars(true);
  if(action==='calendar-prefer') {
    try {calendarAccount=await api(action,{provider:p});calendarStatusAt=Date.now();if(panel.open)showCalendarSettings();else render();}catch(error){message(error.message);}
  }
  if(action==='calendar-disconnect')show('Disconnect '+calendarNames[p]+'?', '<div class="stack"><p>Enkai will stop checking this calendar and syncing its dinner invitations. Existing calendar events remain.</p><button data-action="calendar-confirm-disconnect" data-provider="'+p+'">Disconnect calendar</button><button data-action="calendar-settings">Keep connected</button></div>');
  if(action==='calendar-confirm-disconnect') {
    try {calendarAccount=await api('calendar-disconnect',{provider:p});calendarChecks.clear();showCalendarSettings();}catch(error){message(error.message);}
  }
  if(action==='cancel-dinner'&&activeMeal?.organizer)show('Cancel this dinner?', '<div class="stack"><p>Guests will see that the dinner is cancelled. Any calendar invitation sent through Enkai will be cancelled too.</p><button data-action="confirm-cancel-dinner">Cancel dinner & notify guests</button><button data-action="calendar-back">Keep dinner</button></div>');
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
