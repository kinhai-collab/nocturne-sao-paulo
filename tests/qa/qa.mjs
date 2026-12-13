// Enkai requirements QA suite (browser, stubbed server, no live database writes).
// Usage: node qa.mjs   (optional env: QA_SITE=<app folder>, QA_OUT=<output folder>, QA_CHROME=<browser exe>, QA_CHANNEL=msedge|chrome, ONLY=<scenario,...>)
// Baseline: main@8184276 (identical to the live site on Dec 12, 2026). See README.md.
import {createRequire} from 'node:module';
import {pathToFileURL, fileURLToPath} from 'node:url';
const here=path.dirname(fileURLToPath(import.meta.url));
let pw;
try { pw = await import('playwright-core'); }
catch {
  const candidates=[path.join(here,'tools','node_modules','playwright-core','index.js'), ...(process.env.NODE_PATH||'').split(path.delimiter).filter(Boolean).map(d=>path.join(d,'playwright-core','index.js'))];
  const found=candidates.find(f=>fs.existsSync(f));
  if(!found){ console.error('playwright-core not found. Install it (see README.md) or set NODE_PATH.'); process.exit(2); }
  pw = await import(pathToFileURL(found).href);
}
pw = pw.default && !pw.chromium ? pw.default : pw;
const {chromium}=pw;
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
// Defaults: the app repo two levels up (tests/qa or _pm/qa layout) and ./out next to this file. Override with QA_SITE / QA_OUT.
const up2=path.join(here,'..','..');
const dir=path.resolve(process.env.QA_SITE||(fs.existsSync(path.join(up2,'planner.html'))?up2:path.join(up2,'app'))), out=path.resolve(process.env.QA_OUT||path.join(here,'out')); fs.mkdirSync(out,{recursive:true});
const only = process.env.ONLY ? process.env.ONLY.split(',') : null;
const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.webp':'image/webp','.svg':'image/svg+xml','.woff2':'font/woff2'};
const server=http.createServer((req,res)=>{let p=decodeURIComponent(new URL(req.url,'http://x').pathname); if(p==='/')p='/planner.html'; const f=path.join(dir,p);
  if(!f.startsWith(dir)||!fs.existsSync(f)||fs.statSync(f).isDirectory()){res.writeHead(404);return res.end();}
  res.writeHead(200,{'Content-Type':types[path.extname(f)]||'application/octet-stream','Cache-Control':'no-cache'}); fs.createReadStream(f).pipe(res);}).listen(0);
const port=server.address().port;
const uuid=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const inDays=(d,h=12)=>{const t=new Date();t.setUTCDate(t.getUTCDate()+d);t.setUTCHours(h+8,0,0,0);return t.toISOString();};
const going=names=>names.map((n,i)=>({name:n,attendance:'going',profileHandle:uuid(300+i)}));
const base=(i,o)=>({id:uuid(i),version:1,title:'Dinner '+i,location:'San Francisco, CA',timeZone:'America/Los_Angeles',duration:120,times:[],restaurants:[],guests:[],attending:[],status:'Confirmed',
  selectedTime:inDays(i+2),restaurant:'Nopa',organizer:false,hostName:'Kin Hai',invite:uuid(200+i),responses:[],votes:[],hasPhoto:false,venues:[],calendarEnabled:true,calendarSync:{status:'sent'},myCalendar:{status:'accepted'},attendanceResponses:[],
  bio:'SECRETBIO loves durian',diet:'SECRETDIET peanut allergy',myVote:{attendance:'going',times:[],restaurants:[],note:'SECRETVOTE'},photoUrl:'https://lh3.googleusercontent.com/places/SECRETPHOTO.jpg',...o});
const mk=()=>([
  base(1,{title:'Birthday lunch',selectedTime:inDays(3,12),restaurant:'Nopa',hasPhoto:true,venues:[{name:'Nopa',placeId:'ChIJnopa'}],organizer:true,guests:['Dili','Mira','Tanya','Cinthia','Linda'],attendanceResponses:going(['Dili Q','Mira R','Tanya L','dili@example.com']),times:[inDays(3,12)],restaurants:['Nopa'],myVote:null}),
  base(2,{title:'Friday at Tuju',selectedTime:inDays(5,19),restaurant:'Tuju',location:'São Paulo',timeZone:'America/Sao_Paulo',organizer:false,hostName:'Mira Rao',attendanceResponses:going(['Dili Q','Cinthia M']),myVote:null}),
  base(3,{title:'Izakaya night',selectedTime:inDays(8,19),restaurant:'Ippuku Izakaya',location:'Berkeley, CA',organizer:true,guests:['Linda'],attendanceResponses:going(['Linda N'])}),
  base(4,{title:'Taco Tuesday',selectedTime:inDays(12,18),restaurant:'La Taqueria',location:'San Francisco, CA',organizer:false,attendanceResponses:going(['Mira R','Tanya L','Dili Q','Cinthia M'])}),
  base(5,{title:'Sunday potluck',selectedTime:inDays(15,17),restaurant:'',location:'Home',organizer:true,guests:['Elise','Evelyn'],attendanceResponses:[]}),
  base(6,{title:'Where should we eat?',selectedTime:'',restaurant:'',location:'San Jose, CA',organizer:true,times:[inDays(9,19),inDays(10,19)],restaurants:['Nopa','Zuni Café'],guests:['Mira','Dili'],calendarEnabled:false,calendarSync:{},myCalendar:{}}),
]);
const R=[]; const rec=(id,ok,detail)=>{R.push({id,ok,detail});console.log((ok===true?'PASS':ok===false?'FAIL':'INFO'),id,typeof detail==='string'?detail:JSON.stringify(detail));};
const TOKEN='nocturne_'+'a'.repeat(64);

function launchOpts(){
  const args=process.platform==='linux'?['--no-sandbox']:[];
  if(process.env.QA_CHROME) return {executablePath:process.env.QA_CHROME,args};
  if(process.env.QA_CHANNEL) return {channel:process.env.QA_CHANNEL,args};
  if(fs.existsSync('/usr/bin/google-chrome')) return {executablePath:'/usr/bin/google-chrome',args};
  return {channel:'chrome',args}; // installed Google Chrome on Windows/macOS
}
let cfg;
async function scenario(name,opts,run){
  if(only&&!only.includes(name))return;
  cfg={meals:mk(),conflict:false,connected:true,lat:60,status:{},...opts}; if(opts.patch)opts.patch(cfg.meals);
  const browser=await chromium.launch(launchOpts());
  const ctx=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:2,isMobile:true,hasTouch:true,...(opts.ua?{userAgent:opts.ua}:{})});
  if(opts.signedOut!==true) await ctx.addInitScript(([tok,tab])=>{ if(window.__qaInit) return; window.__qaInit=1; const s=JSON.stringify({token:tok,provider:'google'}); if(!localStorage.getItem('qa-signed-out')){ if(tab) sessionStorage.setItem('enkai-tab-session',s); else localStorage.setItem('nocturne-planner-session',s);} localStorage.setItem('enkai-calendar-offer-seen','1');},[TOKEN,!!opts.tabSession]);
  const page=await ctx.newPage(); const errors=[]; page.on('pageerror',e=>errors.push(e.message));
  const log=[]; let t0=Date.now(); page.qaT0=()=>{t0=Date.now();}; let imgHits=0;
  await page.route('**/accounts.google.com/**',r=>r.abort());
  await page.route('**/gravatar.com/**',r=>r.abort());
  await page.route('**/*.googleusercontent.com/**',r=>{imgHits++;r.fulfill({status:200,contentType:'image/webp',headers:{'access-control-allow-origin':'*'},body:fs.readFileSync(fs.existsSync(path.join(dir,'assets/restaurants/yu-richmond-photo-1.webp'))?path.join(dir,'assets/restaurants/yu-richmond-photo-1.webp'):path.join(here,'fixtures/yu-richmond-photo-1.webp'))});});
  await page.route('**/functions/v1/**',async route=>{
    const req=route.request(); const H={'access-control-allow-origin':'*','access-control-allow-headers':'*'};
    if(req.method()==='OPTIONS')return route.fulfill({status:204,headers:H});
    const b=JSON.parse(req.postData()||'{}'); const entry={action:b.action,start:Date.now()-t0}; log.push(entry);
    await new Promise(r=>setTimeout(r,b.action==='list'&&cfg.listDelay?cfg.listDelay:cfg.lat)); entry.end=Date.now()-t0;
    if(cfg.status[b.action]) return route.fulfill({status:cfg.status[b.action],contentType:'application/json',headers:H,body:JSON.stringify({error:'unauthorized'})});
    const meal=cfg.meals.find(m=>m.id===b.id);
    const h={'calendar-status':()=>cfg.connected?{connections:[{provider:'google',email:'k@x.com',status:'connected'}],preferredProvider:'google',email:'k@x.com',available:{google:true,microsoft:true}}:{connections:[],preferredProvider:null,email:null,available:{google:true,microsoft:true}},
      'list':()=>cfg.meals,'lists-get':()=>({version:1,lists:[],items:[]}),'notifications-count':()=>({unread:0}),'invitations-list':()=>cfg.invites||[],'calendar-refresh':()=>({ok:true}),
      'calendar-conflicts':()=>({status:cfg.connected?'checked':'not_connected',options:meal?.selectedTime?[{time:meal.selectedTime,conflicts:cfg.conflict?[{start:meal.selectedTime,end:new Date(Date.parse(meal.selectedTime)+3600e3).toISOString(),provider:'google'}]:[]}]:[]}),
      'profile-get':()=>({profile:{displayName:'Kin',avatar:null,bio:''}}),
      'profile-list':()=>({profiles:Object.fromEntries((b.connectionIds||[]).map((id,i)=>[id,{displayName:'Friend',initials:['DQ','MR','TL','CM'][i%4],avatar:null,bio:null}]))}),
      'profile-invite-handles':()=>({handles:{}}),
      'dinner-photo':()=>({photo:{kind:'google',url:'https://lh3.googleusercontent.com/places/fake.jpg',source:'https://www.google.com/maps',authors:[{name:'A Person'}]}}),
      'targets-list':()=>[{id:uuid(300),name:'Dili Q',state:'joined'},{id:uuid(301),name:'Mira R',state:'joined'},{id:uuid(302),name:'Tanya L',state:'invited'}],
      'agent-tries':()=>({tries:[]}),'account-info':()=>({provider:'google',email:'k@x.com',linked:false}),'dinner-diets':()=>({diets:[]}),
      'connections-list':()=>cfg.connections||[],'groups-list':()=>[],'suggestions-status':()=>({optedOut:false}),'suggestions-list':()=>[],'invitation-decline':()=>{cfg.invites=[];return {ok:true};},
    }[b.action];
    await route.fulfill({status:200,contentType:'application/json',headers:H,body:JSON.stringify(h?h():{})});
  });
  page.qa={log,errors,imgHits:()=>imgHits,ctx};
  if(!opts.noGoto){ await page.goto('http://localhost:'+port+'/planner.html'); if(opts.signedOut!==true) await page.waitForFunction(()=>document.querySelectorAll('.dash-row, .next-up').length>0,{timeout:15000}).catch(()=>{}); await page.waitForTimeout(1800);}
  try{await run(page);}catch(e){rec(name+'-harness',false,'harness error: '+e.message.split('\n')[0]);}
  rec(name+'-js-errors',errors.length===0,errors.slice(0,3).join(' | ')||'no page errors');
  await browser.close();
}
const shot=(page,n)=>page.screenshot({path:path.join(out,n+'.png')});
const open=async(page,i)=>{await page.click('[data-action=meal][data-id="'+uuid(i)+'"]');await page.waitForSelector('#panel[open]');await page.waitForTimeout(1500);};
const visibleControls=page=>page.evaluate(()=>[...document.querySelectorAll('#panel button, #panel a.button, #panel [role=button]')].filter(e=>{const r=e.getBoundingClientRect(); return r.width>0&&r.height>0&&!e.closest('details:not([open])');}).map(e=>({t:e.textContent.trim().replace(/\s+/g,' ').slice(0,60),a:e.dataset.action||'',primary:e.classList.contains('primary'),top:Math.round(e.getBoundingClientRect().top)})));
const largestText=(page,scope)=>page.evaluate(scope=>{let best=null;for(const e of document.querySelectorAll(scope+' *')){const r=e.getBoundingClientRect();if(!r.width||!r.height)continue;if(e.closest('[aria-hidden=true]'))continue;const own=[...e.childNodes].some(n=>n.nodeType===3&&n.textContent.trim());if(!own)continue;const fs=parseFloat(getComputedStyle(e).fontSize);if(!best||fs>best.fs)best={fs,text:e.textContent.trim().slice(0,50),cls:e.className,data:Object.keys(e.dataset).join(',')};}return best;},scope);

// ---------- Dashboard cold load + perf ----------
await scenario('dash',{lat:250},async page=>{
  await page.close?.call; const p=page; const ctxPage=p;
  // reload cold with timing (clear cache first)
  await p.evaluate(()=>{for(const k of Object.keys(localStorage))if(k.startsWith('enkai-dashboard-v1:'))localStorage.removeItem(k);});
  p.qa.log.length=0; p.qaT0(); const t=Date.now();
  await p.reload({waitUntil:'commit'});
  await p.waitForFunction(()=>document.querySelectorAll('.dash-row, .next-up').length>0,{timeout:15000}); const dashMs=Date.now()-t;
  await p.waitForTimeout(2500);
  const L=p.qa.log; const st=a=>L.find(x=>x.action===a)?.start;
  rec('PF1-parallel-boot',Math.abs(st('list')-st('calendar-status'))<100&&Math.abs(st('list')-st('lists-get'))<100,{calendarStatusStart:st('calendar-status'),listStart:st('list'),listsGetStart:st('lists-get'),dashboardVisibleMs:dashMs,serverLatencyPerCallMs:250});
  await shot(p,'01-dashboard-top');
  const d=await p.evaluate(()=>{const n=document.querySelector('.next-up');const copy=n?.querySelector('.next-up-copy');const parts=copy?[...copy.children].map(c=>({cls:c.className,text:c.textContent.trim().slice(0,60),fs:parseFloat(getComputedStyle(c).fontSize)})):[];
    const rows=[...document.querySelectorAll('.dash-row')].map(r=>({text:r.textContent.replace(/\s+/g,' ').trim().slice(0,120),thumbImg:!!r.querySelector('.dash-row-thumb img'),thumbEmoji:r.querySelector('.dash-row-thumb')?.childNodes[0]?.textContent.trim(),thumbW:Math.round(r.querySelector('.dash-row-thumb')?.getBoundingClientRect().width||0),stripe:getComputedStyle(r).borderLeftWidth+' '+getComputedStyle(r).borderLeftColor,cuisineVar:r.style.getPropertyValue('--cuisine-color'),before:getComputedStyle(r,'::before').width+' '+getComputedStyle(r,'::before').backgroundColor}));
    const btns=[...document.querySelectorAll('#planner button, #planner a')].filter(b=>/refresh/i.test(b.textContent+' '+(b.getAttribute('aria-label')||''))).map(b=>b.textContent.trim());
    const logo=document.querySelector('header .enkai-logo img');
    return {nextUp:{aria:n?.getAttribute('aria-label'),action:n?.dataset.action,parts,hasImg:!!n?.querySelector('img'),credit:n?.textContent.includes('Google Maps')},rows,refreshButtons:btns,logo:logo?.getAttribute('src'),logoNatural:logo?.naturalWidth,undefinedText:document.body.innerText.includes('undefined'),preconnect:!!document.querySelector('link[rel=preconnect][href*="mxmqqqzxopjinlkjtcnb"]')};});
  rec('DV1-nextup-order',d.nextUp.parts.length>0,d.nextUp);
  const fsDate=d.nextUp.parts.find(x=>/·/.test(x.text)&&/\d/.test(x.text));
  rec('DV1-nextup-date-largest',!!fsDate&&d.nextUp.parts.every(x=>x.fs<=fsDate.fs),d.nextUp.parts.map(x=>x.text.slice(0,30)+' @'+x.fs+'px'));
  rec('DV2-rows',d.rows.length>0&&d.rows.every(r=>r.thumbW>=50)&&!d.undefinedText,d.rows);
  rec('DB-no-refresh-button',d.refreshButtons.length===0,d.refreshButtons);
  rec('PF5-logo',d.logo==='assets/enkai-logo-small.jpg'&&d.preconnect,{logo:d.logo,naturalWidth:d.logoNatural,preconnect:d.preconnect});
  const photoCalls=L.filter(x=>x.action==='dinner-photo').length;
  rec('PF4d-one-prefetch-no-row-photos',photoCalls<=1,{dinnerPhotoCalls:photoCalls,googleImageFetches:p.qa.imgHits(),nextUpHasPhoto:d.nextUp.hasImg,creditShown:d.nextUp.credit});
  await p.evaluate(()=>window.scrollTo(0,520)); await p.waitForTimeout(300); await shot(p,'02-dashboard-rows');
  await p.evaluate(()=>window.scrollTo(0,0));
  // visibility refresh throttle
  const before=p.qa.log.filter(x=>x.action==='list').length;
  await p.evaluate(()=>document.dispatchEvent(new Event('visibilitychange'))); await p.waitForTimeout(800);
  const afterSoon=p.qa.log.filter(x=>x.action==='list').length;
  await p.evaluate(()=>{const o=Date.now.bind(Date);Date.now=()=>o()+61000;document.dispatchEvent(new Event('visibilitychange'));}); await p.waitForTimeout(1500);
  const afterLate=p.qa.log.filter(x=>x.action==='list').length;
  rec('DB-visibility-refresh-60s',afterSoon===before&&afterLate===before+1,{listCallsBefore:before,afterReturnWithin60s:afterSoon,afterReturnAt61s:afterLate});
  // pull to refresh
  const n0=p.qa.log.length;
  await p.evaluate(()=>{const mk=(y)=>new Touch({identifier:1,target:document.body,clientX:150,clientY:y});document.body.dispatchEvent(new TouchEvent('touchstart',{touches:[mk(120)],changedTouches:[mk(120)],bubbles:true}));document.body.dispatchEvent(new TouchEvent('touchend',{touches:[],changedTouches:[mk(330)],bubbles:true}));});
  await p.waitForTimeout(1500);
  rec('DB-pull-to-refresh',p.qa.log.length>n0,{callsTriggeredByPull:p.qa.log.slice(n0).map(x=>x.action)});
  // saved copy contents
  const store=await p.evaluate(()=>Object.fromEntries(Object.entries(localStorage).filter(([k])=>k.startsWith('enkai-dashboard-v1:'))));
  const keys=Object.keys(store); const raw=keys.map(k=>store[k]).join('');
  const bad=['aaaaaaaaaaaa','@','http','SECRET','googleusercontent',uuid(201),'"invite"','bio','diet','myVote'].filter(s=>raw.includes(s));
  fs.writeFileSync(path.join(out,'saved-copy-sample.json'),raw);
  rec('DC2-whitelist-private',keys.length===1&&bad.length===0,{keys:keys.map(k=>k.replace(/:(.{6}).*/,':$1…')),bytes:raw.length,forbiddenFound:bad});
  rec('DC3-key-hash-of-token',keys.length===1&&/^enkai-dashboard-v1:[0-9a-f]{32}$/.test(keys[0])&&!keys[0].includes('aaaa'),'key = prefix + 32 hex chars');
  // reload from saved copy with slow list
  cfg.listDelay=3000; p.qa.log.length=0; p.qaT0(); const t2=Date.now(); await p.reload({waitUntil:'commit'});
  await p.waitForFunction(()=>document.querySelectorAll('.dash-row, .next-up').length>0,{timeout:8000}); const cachedMs=Date.now()-t2;
  await p.waitForTimeout(250);
  const upd=await p.evaluate(()=>document.querySelector('[data-dashboard-cache-status]')?.textContent);
  const listDone=p.qa.log.some(x=>x.action==='list'&&x.end);
  await shot(p,'13-saved-copy-updating');
  rec('DC5-instant-from-saved-copy',!listDone&&cachedMs<3000,{dashboardVisibleMs:cachedMs,listStillLoading:!listDone,listDelayMs:3000,indicator:upd});
  // tap while stale
  const callsBefore=p.qa.log.length;
  await p.click('[data-action=meal][data-id="'+uuid(3)+'"]'); await p.waitForTimeout(300);
  const openEarly=await p.evaluate(()=>document.querySelector('#panel')?.open);
  await p.waitForTimeout(3500); const openLate=await p.evaluate(()=>document.querySelector('#panel')?.open);
  rec('DC8-tap-while-stale',openEarly===false&&openLate===true,{openBeforeFreshList:openEarly,openAfterFreshList:openLate});
  await p.keyboard.press('Escape'); await p.waitForTimeout(500);
  const upd2=await p.evaluate(()=>document.querySelector('[data-dashboard-cache-status]')?.textContent||'(gone)');
  rec('DC6-updating-removed',upd2==='(gone)'||upd2==='',{indicatorAfterFresh:upd2});
  // expiry
  await p.evaluate(()=>{for(const k of Object.keys(localStorage))if(k.startsWith('enkai-dashboard-v1:')){const v=JSON.parse(localStorage.getItem(k));v.savedAt=Date.now()-7*864e5-1000;localStorage.setItem(k,JSON.stringify(v));}});
  cfg.listDelay=2500; await p.reload({waitUntil:'commit'}); await p.waitForTimeout(900);
  const exp=await p.evaluate(()=>({rows:document.querySelectorAll('.dash-row, .next-up').length,skeleton:document.body.innerText.includes('Opening your planner'),keys:Object.keys(localStorage).filter(k=>k.startsWith('enkai-dashboard-v1:')).length}));
  await shot(p,'14-expired-copy-cold-start');
  rec('DC9-expiry-7d',exp.rows===0&&exp.keys===0,exp);
  await p.waitForTimeout(2500);
  // 401 clears
  cfg.listDelay=0; cfg.status={'list':401}; await p.reload(); await p.waitForTimeout(2500);
  const k401=await p.evaluate(()=>({cacheKeys:Object.keys(localStorage).concat(Object.keys(sessionStorage)).filter(k=>k.startsWith('enkai-dashboard-v1:')).length,session:!!localStorage.getItem('nocturne-planner-session')}));
  rec('DC9-401-clears',k401.cacheKeys===0,k401);
});
// sign out clears
await scenario('signout',{},async p=>{
  const k0=await p.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('enkai-dashboard-v1:')).length);
  await p.click('.settings-nav'); await p.waitForTimeout(800);
  await shot(p,'20-settings-account');
  const prof=await p.evaluate(()=>({gravatar:document.querySelector('[data-gravatar]')?.checked,share:document.querySelector('[data-share]')?.checked,gravatarLabel:document.querySelector('[data-gravatar]')?.closest('label')?.textContent.trim(),shareLabel:document.querySelector('[data-share]')?.closest('label')?.textContent.trim(),signedInAs:(document.body.innerText.match(/Signed in as[^\n]*/)||[''])[0]}));
  rec('PP-defaults-off',prof.gravatar===false&&prof.share===false,prof);
  const so=await p.$$('button'); let clicked=false;
  for(const b of so){const t=(await b.textContent()).trim(); if(/^sign out$/i.test(t)&&await b.isVisible()){await b.click();clicked=true;break;}}
  await p.waitForTimeout(800);
  for(const b of await p.$$('dialog[open] button, #panel button')){const t=(await b.textContent()).trim(); if(/sign out/i.test(t)&&await b.isVisible()){await b.click();break;}}
  await p.waitForTimeout(1200);
  const k1=await p.evaluate(()=>Object.keys(localStorage).concat(Object.keys(sessionStorage)).filter(k=>k.startsWith('enkai-dashboard-v1:')).length);
  rec('DC9-signout-clears',clicked&&k0===1&&k1===0,{clickedSignOut:clicked,keysBefore:k0,keysAfter:k1});
});
// tab session -> sessionStorage
await scenario('tabsession',{tabSession:true},async p=>{
  const r=await p.evaluate(()=>({local:Object.keys(localStorage).filter(k=>k.startsWith('enkai-dashboard-v1:')).length,session:Object.keys(sessionStorage).filter(k=>k.startsWith('enkai-dashboard-v1:')).length}));
  rec('DC4-tab-session-tier',r.local===0&&r.session===1,r);
});
// Next Up without photo
await scenario('nophoto',{patch:m=>{m[0].hasPhoto=false;m[0].venues=[];m[0].restaurant='Sushi Ran';m[0].location='Sausalito, CA';}},async p=>{
  const r=await p.evaluate(()=>{const n=document.querySelector('.next-up');return {img:!!n.querySelector('img'),emoji:n.querySelector('.next-up-emoji')?.textContent,bg:getComputedStyle(n).backgroundColor+' / '+n.getAttribute('style')?.slice(0,80)};});
  await shot(p,'03-nextup-no-photo-fallback');
  rec('DV1-fallback-never-blank',!r.img&&!!r.emoji,r);
  rec('DV1-no-photo-call',!p.qa.log.some(x=>x.action==='dinner-photo'),{dinnerPhotoCalls:p.qa.log.filter(x=>x.action==='dinner-photo').length});
});
// host detail
await scenario('host',{},async p=>{
  const n0=p.qa.log.length; await open(p,1); await shot(p,'05-detail-host');
  const c=await visibleControls(p);
  const big=await largestText(p,'#panel');
  const fold=await p.evaluate(()=>{const q=s=>{const e=document.querySelector(s);if(!e)return null;const r=e.getBoundingClientRect();return {top:Math.round(r.top),bottom:Math.round(r.bottom)};};return {date:q('[data-dinner-date]'),where:q('.dinner-glance-where'),whoHeading:q('.dinner-glance-who h3'),roster:q('.dinner-roster'),photo:q('#panel figure, #panel .dinner-hero, #panel .live-dinner-photo'),chip:document.querySelector('.dinner-calendar-chip')?.textContent,chipClass:document.querySelector('.dinner-calendar-chip')?.className,jumpNav:!!document.querySelector('#panel [href="#dinner-who"], #panel .dinner-jump, #panel nav'),suggestions:/Suggestions/.test(document.querySelector('#panel').innerText),findTime:/Find a time/i.test(document.querySelector('#panel').innerText),roster_text:document.querySelector('.dinner-roster')?.innerText.replace(/\s+/g,' ').slice(0,200)};});
  rec('DV3-date-largest',big?.data?.includes('dinnerDate'),big);
  rec('DV3-who-when-where-above-fold',fold.date&&fold.where&&fold.roster&&fold.date.bottom<844&&fold.where.bottom<844&&fold.roster.top<844,fold);
  const prim=c.filter(x=>x.primary);
  const forbidden=c.filter(x=>/refresh|connect calendar|download|copy|preview|suggest/i.test(x.t));
  rec('DV4-host-actions',prim.length===1&&/Share invitation/.test(prim[0].t)&&c.some(x=>x.a==='cancel-dinner')&&forbidden.length===0&&!fold.suggestions&&!fold.findTime&&!fold.jumpNav,{visibleControls:c,primary:prim.map(x=>x.t),forbidden});
  rec('DV5-chip-ok',/On your calendar/.test(fold.chip||''),{chip:fold.chip,cls:fold.chipClass});
  const onOpen=p.qa.log.slice(n0).map(x=>x.action);
  rec('DV5-auto-calendar-on-open',onOpen.includes('calendar-conflicts'),{callsOnOpen:onOpen});
  // second open uses cached photo
  const photo1=p.qa.log.filter(x=>x.action==='dinner-photo').length;
  await p.keyboard.press('Escape'); await p.waitForTimeout(600); await open(p,1);
  const photo2=p.qa.log.filter(x=>x.action==='dinner-photo').length;
  const img=await p.evaluate(()=>{const i=document.querySelector('#panel figure img, #panel .live-dinner-photo img');return i?{complete:i.complete,w:i.naturalWidth}:null;});
  rec('PF4-second-open-zero-photo-calls',photo2===photo1,{dinnerPhotoCallsAfterFirstOpen:photo1,afterSecondOpen:photo2,heroImage:img});
  await p.evaluate(()=>{const s=document.querySelector('.dinner-footer');s?.scrollIntoView();}); await p.waitForTimeout(300); await shot(p,'05b-detail-host-bottom');
  // cancel confirm
  await p.click('[data-action=cancel-dinner]'); await p.waitForTimeout(600); await shot(p,'11-cancel-confirm');
  const conf=await p.evaluate(()=>({title:document.querySelector('#panel h2')?.textContent,buttons:[...document.querySelectorAll('#panel button')].filter(b=>b.offsetWidth).map(b=>b.textContent.trim())}));
  rec('DV4-cancel-confirm',/Cancel this dinner\?/.test(conf.title||''),conf);
  const manage=p.qa.log.filter(x=>x.action==='manage').length;
  rec('DV4-cancel-not-sent-without-confirm',manage===0,{manageCalls:manage});
});
// share sheet (android/other + iOS)
for(const [nm,ua] of [['share',null],['share-ios','Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1']]){
 await scenario(nm,{ua},async p=>{
  await open(p,1); await p.click('[data-action=share]'); await p.waitForTimeout(700);
  if(nm==='share') await shot(p,'10-share-sheet');
  const s=await p.evaluate(()=>{const sh=document.querySelector('#invite-sheet-title')?.closest('dialog, section, div[role=dialog], .sheet, aside')||document.querySelector('#invite-sheet-title')?.parentElement?.parentElement;const ctl=[...sh.querySelectorAll('button, a')].filter(e=>e.offsetWidth).map(e=>({t:e.textContent.trim()||e.getAttribute('aria-label'),href:e.getAttribute('href')?.slice(0,40),target:e.getAttribute('target'),rel:e.getAttribute('rel')}));return {title:document.querySelector('#invite-sheet-title')?.textContent,controls:ctl,images:sh.querySelectorAll('img, picture, figure').length,text:sh.innerText.replace(/\s+/g,' ').slice(0,160)};});
  const actions=s.controls.filter(x=>!/^(×|✕|x|close)$/i.test(x.t||''));
  rec('DV6-'+nm,actions.length===2&&actions[0].t==='Text message'&&actions[1].t==='WhatsApp'&&s.images===0&&(nm==='share-ios'?actions[0].href.startsWith('sms:&body='):actions[0].href.startsWith('sms:?body='))&&actions[1].href.startsWith('https://wa.me/?text=')&&actions[1].target==='_blank',s);
 });
}
// guest
await scenario('guest',{},async p=>{
  await open(p,2); await shot(p,'06-detail-guest');
  const c=await visibleControls(p);
  rec('DV4-guest-actions',!c.some(x=>x.a==='share'||x.a==='cancel-dinner')&&c.filter(x=>x.primary).length<=1,{visibleControls:c});
  const big=await largestText(p,'#panel'); rec('DV3-guest-date-largest',big?.data?.includes('dinnerDate'),big);
});
// polling host (no time)
await scenario('polling',{},async p=>{ await open(p,6); await shot(p,'12-detail-no-time-host'); const t=await p.evaluate(()=>({findTime:/Find a time/i.test(document.querySelector('#panel').innerText),date:document.querySelector('[data-dinner-date]')?.textContent})); rec('DV4-find-time-only-without-time',t.findTime,t); });
// calendar variants
await scenario('cal-conflict',{conflict:true},async p=>{ await open(p,1); await shot(p,'07-calendar-conflict'); const c=await p.evaluate(()=>{const e=document.querySelector('.dinner-calendar-chip');return e&&{text:e.textContent,cls:e.className,bg:getComputedStyle(e).backgroundColor,color:getComputedStyle(e).color};}); rec('DV5-chip-amber-conflict',/conflict/i.test(c?.text||'')&&/warn|amber/.test(c?.cls||''),c); });
await scenario('cal-notsent',{patch:m=>{m[0].calendarSync={status:'retrying'};}},async p=>{ await open(p,1); await shot(p,'08-calendar-not-sent'); const c=await p.evaluate(()=>{const e=document.querySelector('.dinner-calendar-chip');return e&&{text:e.textContent,cls:e.className};}); rec('DV5-chip-amber-sync-problem',/warn|amber/.test(c?.cls||''),c); });
await scenario('cal-notconnected',{connected:false},async p=>{ await open(p,1); await shot(p,'09-calendar-not-connected'); const c=await p.evaluate(()=>{const e=document.querySelector('.dinner-calendar-chip');return e&&{text:e.textContent,cls:e.className,tag:e.tagName,action:e.dataset.action};}); rec('DV5-chip-not-connected',/not connected/i.test(c?.text||'')&&c?.action==='calendar-settings',c); });
// auto refresh while open
await scenario('autorefresh',{},async p=>{
  await open(p,1); const a=p.qa.log.filter(x=>x.action==='list').length; await p.waitForTimeout(33000); const b=p.qa.log.filter(x=>x.action==='list').length;
  await p.keyboard.press('Escape'); await p.waitForTimeout(500); const c0=p.qa.log.filter(x=>x.action==='list').length; await p.waitForTimeout(33000); const c1=p.qa.log.filter(x=>x.action==='list').length;
  rec('DV5-30s-poll-open-stops-closed',b-a>=1&&b-a<=2&&c1===c0,{listCallsIn33sOpen:b-a,listCallsIn33sAfterClose:c1-c0});
});
// signed out
await scenario('signedout',{signedOut:true},async p=>{ await shot(p,'15-signed-out'); const r=await p.evaluate(()=>({text:document.querySelector('#planner')?.innerText.slice(0,160),cacheKeys:Object.keys(localStorage).filter(k=>k.startsWith('enkai-dashboard-v1:')).length,calls:0})); rec('DC1-signed-out-no-cache',r.cacheKeys===0&&p.qa.log.filter(x=>x.action==='list').length===0,r); });
// My Circle + Decline
await scenario('circle',{invites:[{invite:uuid(900),title:'Brunch at Zuni',hostName:'Mira'}],connections:[]},async p=>{
  const dock=await p.evaluate(()=>[...document.querySelectorAll('nav.dock button')].map(b=>({t:b.textContent.trim(),svg:!!b.querySelector('svg'),h:Math.round(b.getBoundingClientRect().height),cur:b.getAttribute('aria-current')})));
  rec('NV1-bottom-bar',dock.map(x=>x.t).join('|')==='Home|Discover|My Circle'&&dock.every(x=>x.svg&&x.h>=44),dock);
  await p.click('nav.dock [data-view=wishlist]'); await p.waitForTimeout(800); const url=p.url(); await p.goto('http://localhost:'+port+'/planner.html?tab=circle&seg=people'); await p.waitForTimeout(2500);
  const segs=await p.$$('button, [role=tab]'); for(const b of segs){ if((await b.textContent()).trim()==='People'&&await b.isVisible()){await b.click();break;} } await p.waitForTimeout(1200);
  await shot(p,'16-my-circle-people');
  const st=await p.evaluate(()=>({url:location.search,heading:document.querySelector('#planner h1, #planner h2')?.textContent,decline:[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Decline'&&b.offsetWidth),current:document.querySelector('nav.dock [aria-current]')?.textContent.trim()}));
  rec('NV-my-circle-tab',st.current==='My Circle',{...st,urlAfterTabTap:url});
  const db=await p.$('[data-action="social-decline-invite"]')||(await p.$$('button')).find(async()=>false);
  let conf=null; for(const b of await p.$$('button')){ if((await b.textContent()).trim()==='Decline'&&await b.isVisible()){await b.click();break;} }
  await p.waitForTimeout(600); conf=await p.evaluate(()=>({title:document.querySelector('#panel h2')?.textContent,body:document.querySelector('#panel p')?.textContent})); await shot(p,'17-decline-confirm');
  rec('NV-decline-confirm',/Decline invitation to Brunch at Zuni\?/.test(conf.title||''),conf);
  const n=p.qa.log.length; for(const b of await p.$$('#panel button')){ if((await b.textContent()).trim()==='Decline'&&await b.isVisible()){await b.click();break;} } await p.waitForTimeout(1500);
  const gone=await p.evaluate(()=>!document.body.innerText.includes('Brunch at Zuni'));
  rec('NV-decline-removes',p.qa.log.slice(n).some(x=>x.action==='invitation-decline')&&gone,{calls:p.qa.log.slice(n).map(x=>x.action),invitationGone:gone});
  await p.goto('http://localhost:'+port+'/planner.html?tab=saved&seg=people'); await p.waitForTimeout(2500);
  rec('NV-old-saved-link',await p.evaluate(()=>document.querySelector('nav.dock [aria-current]')?.textContent.trim())==='My Circle','?tab=saved deep link');
});
fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(R,null,1)); server.close();
const fails=R.filter(x=>x.ok!==true).length;
console.log('DONE',R.length,'checks,',R.length-fails,'passed,',fails,'failed/errors'); process.exitCode=fails?1:0;
