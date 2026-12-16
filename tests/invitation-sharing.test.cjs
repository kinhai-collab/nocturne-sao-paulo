const {strict:assert}=require('node:assert');
const {test}=require('node:test');
const fs=require('node:fs');
const vm=require('node:vm');
const {section,planner,mobile,baseMeal,escape,loadMealLabels}=require('./helpers/dinner-render.cjs');
const window={EnkaiMealName:require('../meal-name.js')};
vm.runInNewContext(fs.readFileSync('meal-time.js','utf8'),{window,Intl,Date});
vm.runInNewContext(fs.readFileSync('invitation-sharing.js','utf8'),{window,URL,btoa,Intl,Date});
const sharing=window.EnkaiInvites;
const meal={invite:'11111111-1111-4111-8111-111111111111',hostName:'Kin Hai',restaurant:'Yu Seafood',location:'Toronto',selectedTime:'2026-12-24T23:00:00.000Z',timeZone:'America/Toronto',times:[],restaurants:['Yu Seafood']};
test('Known restaurant links preserve the invitation and theme with no guest identifiers',()=>{
  for(const theme of ['supper-club','after-hours']) {
    const url=new URL(sharing.url(meal,{base:'https://example.com/enkai/planner.html',theme,venue:{id:'yu-seafood'}}));
    assert.equal(url.pathname,'/enkai/invite/yu-seafood.html');
    assert.equal(url.searchParams.get('theme'),theme);
    assert.equal(Buffer.from(url.searchParams.get('code'),'base64url').toString('hex'),meal.invite.replaceAll('-',''));
    assert.equal([...url.searchParams].length,2);
  }
});
test('Share text names the meal in the plan’s time zone without sharing the clock time',()=>{
  assert.equal(sharing.title(meal),'Kin invited you for dinner at Yu Seafood');
  for (const [selectedTime, wording] of [
    ['2026-12-24T12:30:00Z', 'breakfast'], ['2026-12-24T14:00:00Z', 'brunch'],
    ['2026-12-24T17:30:00Z', 'lunch'], ['2026-12-24T20:00:00Z', 'an early supper'],
    ['2026-12-25T03:30:00Z', 'a late-night snack'], ['', 'a date'],
  ]) {
    assert.equal(sharing.title({...meal, selectedTime, timeZone: ''}), 'Kin invited you for '+wording+' at Yu Seafood');
  }
  assert.equal(sharing.title({...meal, restaurant:''}), 'Kin invited you to choose where to eat');
  const text=sharing.text(meal);assert.doesNotMatch(text,/6:00|EST|2026|Dec|RSVP|vote/i);assert.match(text,/view your invitation/);assert(!text.includes('Hai'));assert(!text.includes('booked'));
  assert.equal(sharing.message(meal,'https://example.com/invite').split('https://example.com/invite').length,2);
});
test('SMS invitation links keep the complete encoded message on iOS, Android and desktop', () => {
  const message = 'Zoë & André + 🍣\nhttps://example.com/i?code=abc&theme=supper-club#dinner';
  for (const [platform, prefix] of [['ios', 'sms:&body='], ['android', 'sms:?body='], ['desktop', 'sms:?body=']]) {
    const href = sharing.smsInviteHref(message, platform);
    assert.equal(href, prefix + encodeURIComponent(message));
    assert.equal(decodeURIComponent(href.slice(prefix.length)), message);
  }
});

test('host share sheet offers only Text message and WhatsApp, with the same invitation and preview URL', () => {
  const host = {...meal, organizer: true, hostName: 'André', restaurant: 'Sushi + 🍣 & Co #1',
    version: 3, venues: [{name: 'Sushi + 🍣 & Co #1', placeId: 'place'}]};
  const previewBase = 'https://preview.example/i';
  const link = sharing.url(host, {base: 'https://web.example/planner.html', theme: 'after-hours', previewBase});
  const expected = sharing.message(host, link);
  for (const [userAgent, platform, maxTouchPoints, native, separator] of [
    ['iPhone', '', 0, '', '&'], ['iPad', '', 0, '', '&'], ['iPod', '', 0, '', '&'],
    ['Macintosh', 'MacIntel', 5, '', '&'], ['desktop', '', 0, 'ios', '&'],
    ['Android', '', 1, 'android', '?'], ['Macintosh', 'MacIntel', 0, '', '?'],
    ['Windows', 'Win32', 1, '', '?'],
  ]) {
    const sheets = [];
    const document = {body: {dataset: {plannerTheme: 'after-hours'}}, createElement(tag) {
      assert.equal(tag, 'dialog');
      return {setAttribute(name, value) {this[name] = value;}, addEventListener() {}, showModal() {this.open = true;}};
    }};
    const context = vm.createContext({activeMeal: host, EnkaiInvites: sharing, escape,
      window: {POLL_CONFIG: {invitePreviewBase: previewBase}, Capacitor: native ? {getPlatform: () => native} : undefined},
      location: {href: 'https://web.example/planner.html'}, document,
      guideVenue: () => null, navigator: {userAgent, platform, maxTouchPoints},
      panel: {open: true, querySelector: () => sheets.find(sheet => sheet.open), append: sheet => sheets.push(sheet)}});
    vm.runInContext(section(planner, 'function inviteUrl(', '\nfunction cancellationMessage('), context);
    context.shareInvitation();
    assert.equal(sheets.length, 1);
    const sheet = sheets[0], html = sheet.innerHTML;
    assert(sheet.open);
    assert.equal(sheet['aria-labelledby'], 'invite-sheet-title');
    assert.match(html, /<h2 id="invite-sheet-title">Share invitation<\/h2>/);
    assert.deepEqual([...html.matchAll(/<(a|button)\b[^>]*>([^<]*)<\//g)].map(match => match[2]), ['×', 'Text message', 'WhatsApp']);
    assert.equal(html.replace(/<[^>]*>/g, '').trim().replace(/\s+/g, ' '), 'Share invitation × Text message WhatsApp');
    assert.doesNotMatch(html, /<img\b|<textarea\b|<input\b/);
    const sms = html.match(/href="(sms:[^"]+)"/)[1].replaceAll('&amp;', '&');
    assert.equal(sms, 'sms:' + separator + 'body=' + encodeURIComponent(expected));
    const whatsapp = html.match(/<a[^>]+href="(https:\/\/wa\.me\/\?text=[^"]+)"[^>]*>/)[0];
    assert.match(whatsapp, /target="_blank"/);
    assert.match(whatsapp, /rel="noopener"/);
    assert.equal(new URL(whatsapp.match(/href="([^"]+)"/)[1]).searchParams.get('text'), expected);
    context.shareInvitation();
    assert.equal(sheets.length, 1);
    sheet.open = false;
    for (const unauthorized of [null, {...host, organizer: false}, {...host, cancelled: true}, {...host, hostRemoved: true}]) {
      context.activeMeal = unauthorized;
      context.shareInvitation();
    }
    assert.equal(sheets.length, 1);
  }
});
test('Share messages ignore injected rosters, answers, counts, times and group metadata',()=>{
  const privateMeal={...meal,guests:['PRIVATE_GUEST'],attending:['PRIVATE_ATTENDEE'],joinedCount:987,
    times:['PRIVATE_TIME'],responses:[{name:'PRIVATE_RESPONSE',vote:{times:['PRIVATE_ANSWER']}}],
    attendanceResponses:[{name:'PRIVATE_ATTENDANCE',attendance:'declined'}],members:['PRIVATE_MEMBER'],
    targets:['PRIVATE_TARGET'],venues:[{name:'PRIVATE_VENUE'}],groups:['PRIVATE_GROUP'],
    restaurantTallies:[{value:'PRIVATE_LEADER',count:987}],selectedTime:'2026-12-24T23:00:00.000Z'};
  for(const restaurant of [meal.restaurant,'']) {
    const text=sharing.message({...privateMeal,restaurant},'https://example.com/invite');
    assert.doesNotMatch(text,/PRIVATE_|987|2026|23:00|\d+\s+of\s+\d+|attend|declin|responses|members|targets|votes|ties|leaders/i);
  }
});
test('A restaurant poll avoids featuring one candidate as the selected restaurant',()=>{
  const poll={...meal,restaurant:'',selectedTime:'',times:['a','b'],restaurants:['A','B','C','D']};
  assert.doesNotMatch(sharing.text(poll),/date options|vote|time/i);assert.match(sharing.text(poll),/Options: A, B, C and more/);
  assert.equal(new URL(sharing.url(poll,{base:'https://example.com/planner.html',theme:'after-hours',venue:{id:'yu-seafood'}})).pathname,'/i.html');
});
test('Unknown restaurants have a generic preview; invalid invitations cannot create links',()=>{
  assert.equal(new URL(sharing.url(meal,{base:'https://example.com/planner.html',theme:'invalid'})).pathname,'/i.html');
  assert.throws(()=>sharing.url({...meal,invite:'not-an-invite'},{base:'https://example.com/'}));
  assert(!sharing.title({...meal,hostName:'Your host'}).startsWith('Your invited'));
});
test('Live-search restaurants use a verified configured service, with safe static fallback',()=>{
  const live={...meal,version:3,venues:[{name:meal.restaurant,placeId:'ChIJ_live'}]};
  for(const theme of ['supper-club','after-hours']) {
    const shared=new URL(sharing.url(live,{base:'https://example.com/planner.html',theme,previewBase:'https://preview.example/i'}));
    assert.equal(shared.hostname,'preview.example');assert.equal(shared.pathname,'/i');assert.equal(shared.searchParams.get('theme'),theme);
    assert.equal(shared.searchParams.get('v'),'3');
    assert.equal(shared.searchParams.get('image'),'food1');
  }
  assert.equal(new URL(sharing.url(live,{base:'https://example.com/planner.html',previewBase:'javascript:alert(1)'})).pathname,'/i.html');
  assert.equal(new URL(sharing.url({...live,restaurant:''},{base:'https://example.com/planner.html',previewBase:'https://preview.example/i'})).pathname,'/i.html');
});
test('Every generated preview has server-rendered metadata, an existing JPEG and no dinner token',()=>{
  const venues=JSON.parse(fs.readFileSync('planner-venues.js','utf8').split('=').slice(1).join('=').trim().replace(/;$/,''));
  const photoIds = {};
  for(const venue of venues) {
    if (venue.image) (photoIds[venue.region] ??= {})[venue.name.toLowerCase()] = venue.id;
    const html=fs.readFileSync('invite/'+venue.id+'.html','utf8');
    assert.match(html,/og:title/);assert.match(html,/og:image/);assert.match(html,/image\/jpeg/);assert.match(html,/no-referrer/);
    assert(!html.includes(meal.invite));assert(!html.includes('code='));
    const image=fs.readFileSync('assets/invitations/'+venue.id+'.jpg');assert.equal(image[0],255);assert.equal(image[1],216);
  }
  assert.deepEqual(require('../supabase/functions/_shared/guide-photo-ids.json'), photoIds);
});

const publicBase='https://kinhai-collab.github.io/nocturne-sao-paulo/';
const invitePage=fs.readFileSync('invite.js','utf8');
const code=Buffer.from(meal.invite.replaceAll('-',''),'hex').toString('base64url');
const appLink='<a href="enkai://invite?code='+code+'">Have Enkai Beta? Open in the app</a>';
const safari='Version/18.0 Mobile/15E148 Safari/604.1';
const platforms=[
  {ua:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) '+safari,show:true},
  {ua:'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) '+safari,show:true},
  {ua:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Version/18.0 Safari/605.1.15',touches:5,show:true},
  {ua:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Version/18.0 Safari/605.1.15'},
  {ua:'Mozilla/5.0 (Linux; Android 14) Chrome/129.0 Mobile Safari/537.36'},
  ...['CriOS','FxiOS','EdgiOS','OPiOS','OPT','OPR'].map(browser=>({ua:'Mozilla/5.0 (iPhone) '+safari+' '+browser+'/129.0'})),
  {ua:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'},
  {ua:'Mozilla/5.0 (iPhone) '+safari,native:true},
];
function browserContext({ua,touches=0,native=false}) {
  return {window:native?{Capacitor:{isNativePlatform:()=>true}}:{},navigator:{userAgent:ua,maxTouchPoints:touches}};
}
function invitePageContext(platform,path,query) {
  const redirects=[], help={textContent:''}, webLink={};
  const location=new URL(path+query,publicBase);
  location.replace=destination=>redirects.push(destination);
  const html=fs.readFileSync(path,'utf8');
  help.dataset = {incompleteLink: html.match(/data-incomplete-link="([^"]+)"/)?.[1]};
  const script=html.match(/<script src="([^"]*invite\.js[^"]*)"/)[1];
  const document={querySelector:selector=>{
    if(selector==='#open-invite')return webLink;
    if(selector==='#invite-help')return help;
    if(selector==='script[src*="invite.js"]')return {src:new URL(script,location).href};
    throw Error('Unexpected selector: '+selector);
  }};
  vm.runInNewContext(invitePage,{...browserContext(platform),document,location,URL,URLSearchParams,atob});
  return {redirects,webLink,help};
}

test('short and restaurant pages immediately redirect to the planner on every browser',()=>{
  for(const platform of platforms)for(const path of ['i.html','invite/tuju.html']) {
    const h=invitePageContext(platform,path,'?code='+code+'&theme=after-hours');
    const web=publicBase+'planner.html?theme=after-hours#invite='+meal.invite;
    assert.equal(h.webLink.href,web);
    assert.deepEqual(h.redirects,[web]);
  }
  const legacy=invitePageContext(platforms[0],'i.html','?'+code);
  assert.deepEqual(legacy.redirects,[publicBase+'planner.html#invite='+meal.invite]);
  const invalid=invitePageContext(platforms[0],'i.html','?code=invalid&theme=supper-club');
  assert.deepEqual(invalid.redirects,[]);
  assert.equal(invalid.webLink.href,publicBase+'planner.html?theme=supper-club');
  assert.match(invalid.help.textContent,/Use the full invitation link your host shared to join this date/);
  assert.match(invitePageContext(platforms[0],'invite/tuju.html','').help.textContent,/join this date/);
});

test('only signed-out Safari invitation landings gain the secondary link',()=>{
  function landing(platform) {
    const context=vm.createContext({...browserContext(platform),invite:meal.invite,inviteError:'',invitationPreview:baseMeal(),credential:'',
      escape,socialPersonLabel:escape,EnkaiInvites:sharing,dinnerPhotoMarkup:()=>'',dinnerReportButton:()=>''});
    loadMealLabels(context);
    vm.runInContext(section(mobile,'function invitationLanding(', '\nfunction pastedInviteCode('),context);
    return context;
  }
  const original=landing({ua:'Desktop'}).invitationLanding();
  for(const platform of platforms) {
    const context=landing(platform);
    const html=context.invitationLanding();
    assert.equal(html,platform.show?original.replace('</small>','</small><p><small>'+appLink+'</small></p>'):original);
    context.credential='session';
    assert.doesNotMatch(context.invitationLanding(),/enkai:\/\/invite|Have Enkai Beta/);
  }
  const context=landing(platforms[0]);
  context.invite='invalid';
  assert.equal(context.invitationLanding(),original);
  for(const value of ['',code.slice(1),code+'x','"'+code.slice(1)])assert.equal(context.betaInviteLink(value),'');
  assert.doesNotMatch(fs.readFileSync('planner.html','utf8'),/<script[^>]+src="[^"]*\binvite\.js\b/);
});

test('the planner shares public HTTPS links from the app and keeps the current web base and live previews',()=>{
  for(const native of [true,false]) {
    const base=native?publicBase:'https://web.example/another-path/';
    const context=vm.createContext({window:{EnkaiNativeApp:native?{native}:undefined,
      POLL_CONFIG:{invitePreviewBase:'https://enkai-invites.vercel.app/i'}},EnkaiInvites:sharing,
      location:{href:native?'capacitor://localhost/index.html':base+'planner.html?view=polls'},
      document:{body:{dataset:{plannerTheme:'after-hours'}}},guideVenue:()=>({id:'tuju'})});
    vm.runInContext(section(planner,'function inviteUrl(', '\nfunction invitationMessage('),context);
    const query='?code='+code+'&theme=after-hours';
    assert.equal(context.inviteUrl(meal),base+'invite/tuju.html'+query);
    assert.equal(context.inviteUrl({...meal,restaurant:''}),base+'i.html'+query);
    context.guideVenue=()=>null;
    assert.equal(context.inviteUrl({...meal,version:3,venues:[{name:meal.restaurant,placeId:'place'}]}),
      'https://enkai-invites.vercel.app/i'+query+'&v=3&image=food1');
  }
});

let chromium;
try { ({chromium} = require('playwright')); }
catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }

test('X and Escape dismiss only the share sheet, preserving the host’s plan draft, scroll and refresh timer',
  {skip: !chromium && 'Playwright is unavailable'}, async () => {
    const browser = await chromium.launch({channel: process.env.ENKAI_TEST_BROWSER || undefined});
    try {
      const page = await browser.newPage({viewport:{width:390,height:844}});
      await page.route(/^https?:/, route => route.abort());
      await page.goto(require('node:url').pathToFileURL(require.resolve('../planner.html')).href);
      const dinner = baseMeal({...meal, selectedTime:'2099-12-24T23:00:00Z', organizer:true, version:1, status:'Booked'});
      await page.evaluate(meal => {
        credential = 'test-session';
        state.meals = [meal];
        lastMealRefresh = Date.now();
        api = async () => [];
        render();
      }, dinner);
      await page.locator('[data-action=meal]').first().click();
      await page.locator('.organizer-details > summary').click();
      await page.locator('[data-form=manage] [name=status]').selectOption('Confirmed');
      const scroll = await page.evaluate(() => {
        window.originalWatch = panel.dinnerRefresh;
        window.originalTimer = originalWatch.timer;
        window.originalForm = panel.querySelector('[data-form=manage]');
        panel.scrollTop = 200;
        return panel.scrollTop;
      });
      const share = page.getByRole('button', {name:'Share invitation', exact:true});
      for (const close of ['X','Escape']) {
        await share.click();
        const sheet = page.getByRole('dialog', {name:'Share invitation', exact:true});
        assert.deepEqual(await sheet.getByRole('link').allTextContents(), ['Text message','WhatsApp']);
        if (close === 'X') await sheet.getByRole('button', {name:'Close'}).click();
        else await page.keyboard.press('Escape');
        await sheet.waitFor({state:'detached'});
        assert.deepEqual(await page.evaluate(() => ({
          open: panel.open, sameForm: originalForm === panel.querySelector('[data-form=manage]'),
          choice:originalForm.elements.status.value, editOpen: originalForm.closest('details').open,
          sameWatch:panel.dinnerRefresh === originalWatch && panel.dinnerRefresh.timer === originalTimer,
          focus:document.activeElement.dataset.action, scroll:panel.scrollTop,
        })), {open:true, sameForm:true, choice:'Confirmed', editOpen:true, sameWatch:true, focus:'share', scroll});
      }
      await share.click();
      await page.evaluate(() => panel.close());
      await page.waitForFunction(() => !panel.dinnerRefresh && !panel.querySelector('.invite-sheet'));
      for (const update of [{cancelled:true}, {organizer:false}, {hostRemoved:true}]) {
        await page.evaluate(meal => {
          state.meals = [meal];
          lastMealRefresh = Date.now();
          render();
        }, dinner);
        await page.locator('[data-action=meal]').first().click();
        await share.click();
        await page.evaluate(async update => {
          const changed = {...activeMeal, ...update};
          api = async action => action === 'list' ? [changed] : [];
          await pollDinner(panel.dinnerRefresh);
        }, update);
        await page.locator('dialog.invite-sheet').waitFor({state:'detached'});
        assert.equal(await share.count(), 0);
        await page.getByRole('button', {name:'Close', exact:true}).click();
      }
    } finally { await browser.close(); }
  });
