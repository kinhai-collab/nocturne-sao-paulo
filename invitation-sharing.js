'use strict';
// Shared messages contain generic invitation and restaurant information only.
window.EnkaiInvites = (() => {
  function title(meal) {
    const host = String(meal.hostName || '').trim().split(/\s+/)[0];
    const start = host && host !== 'Your' ? host + ' invited you' : 'You’re invited';
    if (!meal.restaurant) return start + ' to choose where to eat';
    const name = window.EnkaiMealName.mealName(meal.selectedTime, window.EnkaiTime.mealZone(meal));
    const article = name === 'Early supper' ? 'an ' : ['Late-night snack', 'Date'].includes(name) ? 'a ' : '';
    return start + ' for ' + article + name.toLowerCase() + ' at ' + meal.restaurant;
  }
  function text(meal) {
    const options = !meal.restaurant && meal.restaurants?.length ? 'Options: ' + meal.restaurants.slice(0,3).join(', ') + (meal.restaurants.length > 3 ? ' and more' : '') : '';
    return [title(meal), meal.location, options, 'Open Enkai to view your invitation.'].filter(Boolean).join('\n');
  }
  function compactCode(invite) {
    if (!/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(invite || '')) return '';
    const bytes = invite.replaceAll('-','').match(/../g).map(pair=>String.fromCharCode(parseInt(pair,16))).join('');
    return btoa(bytes).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
  }
  function smsInviteHref(message, platform) {
    const separator = platform === 'ios' ? '&' : '?';
    return 'sms:' + separator + 'body=' + encodeURIComponent(message);
  }
  function url(meal, {base,theme,venue,previewBase}) {
    const code = compactCode(meal.invite);
    if (!code) throw Error('This invitation is unavailable.');
    const path = meal.restaurant && venue && /^[a-z0-9-]+$/.test(venue.id) ? 'invite/' + venue.id + '.html' : 'i.html';
    const target = new URL(path,base);
    const livePlace=meal.restaurant && meal.venues?.find(v=>v.name===meal.restaurant && /^[\w-]{1,255}$/.test(v.placeId));
    let preview;
    if(livePlace && !venue && previewBase) {
      try {const candidate=new URL(previewBase);if(candidate.protocol==='https:' && !candidate.username && !candidate.password)preview=candidate;} catch {}
    }
    const destination=preview || target;
    destination.searchParams.set('code',code);
    if (['supper-club','after-hours'].includes(theme)) destination.searchParams.set('theme',theme);
    if(preview && Number.isSafeInteger(meal.version) && meal.version>0)destination.searchParams.set('v',String(meal.version));
    if(preview)destination.searchParams.set('image','food1');
    return destination.href;
  }
  return Object.freeze({title,text,url,compactCode,smsInviteHref,message:(meal,url)=>text(meal)+'\n'+url});
})();
