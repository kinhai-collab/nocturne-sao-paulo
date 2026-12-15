'use strict';

// Account-scoped memory only. Nothing is attached to dinners or saved drafts.
let notificationEpoch = 0;
let notificationTimer = null;
let notificationLoading = false;
let notificationItems = [];
let notificationUnread = 0;
let notificationHasMore = false;
let notificationScreen = false;
let notificationListRequest = 0;

function notificationHost(snapshot) {
  const name = snapshot?.hostFirstName;
  return typeof name === 'string' && name.trim() && !name.includes('@') ? name.trim() : 'Your host';
}
function notificationCopy(kind, snapshot = {}) {
  const restaurant=String(snapshot.restaurant||'');
  const title=planDisplayTitle({title:snapshot.title, selectedTime:snapshot.time, timeZone:snapshot.timeZone || 'UTC', restaurant});
  let date='', time='';
  if(snapshot.time) {
    try {
      const options={timeZone:snapshot.timeZone||'UTC',hour:'numeric',minute:'2-digit',timeZoneName:'short'};
      time=new Intl.DateTimeFormat('en',options).format(new Date(snapshot.time));
      date=new Intl.DateTimeFormat('en',{...options,month:'short',day:'numeric'}).format(new Date(snapshot.time));
    } catch { /* Invalid legacy times never display raw data. */ }
  }
  switch(kind) {
    case 'invited': return notificationHost(snapshot)+' invited you to '+title;
    case 'plan_set': return title+' is set: '+date+' at '+restaurant+'. RSVP is open.';
    case 'time_changed': return title+' moved to '+date;
    case 'place_changed': return title+' is now at '+restaurant;
    case 'cancelled': return notificationHost(snapshot)+' cancelled '+title;
    case 'reminder': return 'Tomorrow: '+title+' at '+time+', '+restaurant;
    case 'suggestions': return 'You have new connection suggestions from past dates';
    case 'suggestions_expiring': return 'Some connection suggestions expire next week';
    default: return '';
  }
}
function notificationLabel(item) {
  const copy = notificationCopy(item.kind,item.snapshot);
  const host = notificationHost(item.snapshot);
  if (!['invited','cancelled'].includes(item.kind) || host === 'Your host') return escape(copy);
  return socialPersonLabel(host,item.hostProfile,{preserveLabel:true}) + escape(copy.slice(host.length));
}
function paintNotificationBell() {
  const bell=document.querySelector('[data-notification-bell]');
  if(!bell)return;
  bell.hidden=!credential;
  const badge=bell.querySelector('[data-notification-badge]');
  badge.hidden=!credential||notificationUnread===0;
  badge.textContent=notificationUnread>9?'9+':String(notificationUnread||'');
}
function clearNotifications() {
  notificationEpoch++;
  notificationListRequest++;
  if(notificationTimer!==null)clearInterval(notificationTimer);
  notificationTimer=null;notificationLoading=false;notificationScreen=false;
  notificationItems=[];notificationUnread=0;notificationHasMore=false;
  paintNotificationBell();
}
function startNotifications() {
  if(!credential)return;
  if(notificationTimer!==null)clearInterval(notificationTimer);
  notificationTimer=setInterval(()=>{if(!document.hidden)fetchNotifications();},60_000);
  fetchNotifications();
}
async function fetchNotifications() {
  if(!credential||document.hidden||notificationLoading)return;
  notificationLoading=true;
  const epoch=notificationEpoch;
  try {
    const result=await socialRequest('notifications-count');
    if(epoch!==notificationEpoch)return;
    notificationUnread=Number(result.unread)||0;paintNotificationBell();
  } catch { /* Polling failures keep the last in-app badge. */ }
  finally {if(epoch===notificationEpoch)notificationLoading=false;}
}
function notificationListMarkup() {
  return '<div class="stack" data-notification-list><button data-action="notifications-read-all">Mark all read</button>'+
    (notificationItems.length?notificationItems.map(item=>'<button class="card notification-item" data-action="notification-open" data-id="'+escape(item.id)+'">'+
      notificationLabel(item)+'</button>').join(''):'<p>No notifications yet.</p>')+
    (notificationHasMore?'<button data-action="notifications-more">Show more</button>':'')+'</div>';
}
async function openNotifications(more = false) {
  if(!credential)return;
  const epoch=notificationEpoch;
  const request=++notificationListRequest;
  if(!more){notificationItems=[];notificationScreen=true;show('Notifications','<p role="status">Loading notifications…</p>');}
  try {
    const result=await socialRequest('notifications-list',{offset:more?notificationItems.length:0});
    if(epoch!==notificationEpoch||request!==notificationListRequest||!notificationScreen||!panel.open)return;
    const rows=(Array.isArray(result.items)?result.items:[]).filter(item=>socialId(item.id)&&notificationCopy(item.kind,item.snapshot));
    notificationItems=more?[...notificationItems,...rows.filter(item=>!notificationItems.some(old=>old.id===item.id))]:rows;
    notificationHasMore=result.hasMore===true;
    show('Notifications',notificationListMarkup());
    // Only the page that was actually displayed is marked. Owner checks are server-side.
    const read=await socialRequest('notifications-read',{ids:rows.map(item=>item.id)});
    if(epoch!==notificationEpoch)return;
    notificationUnread=Number(read.unread)||0;paintNotificationBell();
  } catch(error) {
    if(epoch===notificationEpoch&&request===notificationListRequest&&notificationScreen&&panel.open&&error.message!=='session_changed')
      show('Notifications','<p>Couldn’t load notifications.</p><button data-action="notifications-list">Try again</button>');
  }
}
async function notificationAction(action,id,button) {
  if(!credential)return;
  const epoch=notificationEpoch;
  if(action==='notifications-list')return openNotifications();
  if(action==='notifications-more') {button.disabled=true;try {await openNotifications(true);}finally{button.disabled=false;}return;}
  try {
    if(action==='notifications-read-all') {
      const result=await socialRequest('notifications-read-all');
      notificationUnread=Number(result.unread)||0;paintNotificationBell();return;
    }
    if(action==='notification-open') {
      const result=await socialRequest('notification-open',{id});
      notificationScreen=false;
      if(result.screen==='suggestions')return openFriendsGroups();
      if(result.invite)return openInvitation(result.invite);
      if(result.mealId) {
        await refresh();
        if(epoch!==notificationEpoch)return;
        // Recheck after the list refresh so a concurrent leave cannot open stale data.
        await socialRequest('notification-open',{id});
        const meal=state.meals.find(item=>item.id===result.mealId);
        if(meal){mealDetails(meal);return;}
      }
      show('Notifications','<p>This date is no longer available</p>');
    }
  } catch(error) {
    if(epoch!==notificationEpoch||error.message==='session_changed')return;
    if(action==='notification-open')show('Notifications','<p>This date is no longer available</p>');
    else message('Couldn’t update notifications. Try again.');
  }
}
window.addEventListener('focus',()=>fetchNotifications());
document.addEventListener('visibilitychange',()=>{if(!document.hidden)fetchNotifications();});
