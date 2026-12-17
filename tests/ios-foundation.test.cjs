'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');

const root=path.resolve(__dirname,'..');
const {parseInviteLink, decodeInvitation}=require('../native/ios-invites.js');
const uuid='11111111-1111-4111-8111-111111111111';
const code=Buffer.from(uuid.replaceAll('-',''),'hex').toString('base64url');

test('recognizes existing short invitation links and preserves only opaque invitation UUID',()=>{
  for(const url of [
    'https://kinhai-collab.github.io/nocturne-sao-paulo/i.html?code='+code,
    'https://kinhai-collab.github.io/nocturne-sao-paulo/invite/known-place.html?code='+code,
    'https://enkai-invites.vercel.app/i?code='+code,
    'enkai://invite?code='+code,
    'enkai://invite/?code='+code,
    'https://kinhai-collab.github.io/nocturne-sao-paulo/planner.html#invite='+uuid,
  ]) assert.equal(parseInviteLink(url),uuid,'link should preserve invite: '+url);
  assert.equal(decodeInvitation(code),uuid);
});

test('refuses third-party links, credentials, unsupported paths and malformed invite codes',()=>{
  for(const url of [
    'https://evil.example/i?code='+code,
    'https://kinhai-collab.github.io.evil.example/nocturne-sao-paulo/i.html?code='+code,
    'https://kinhai-collab.github.io/another-project/i.html?code='+code,
    'http://kinhai-collab.github.io/nocturne-sao-paulo/i.html?code='+code,
    'https://attacker@kinhai-collab.github.io/nocturne-sao-paulo/i.html?code='+code,
    'javascript:alert(1)',
    'enkai://login?token=secret',
    'enkai://invite?code=not-a-code',
    'enkai://invite?code='+code+'&token=secret',
    'https://enkai-invites.vercel.app/login?code='+code,
  ]){
    assert.equal(parseInviteLink(url),null,'must not accept '+url);
  }
  assert.equal(parseInviteLink(''),null);
  assert.equal(parseInviteLink('a'.repeat(2049)),null);
  assert.equal(decodeInvitation('malformed'),null);
});

test('iOS static bundle has an index and never includes server files or credentials',()=>{
  const out=path.join(root,'www');
  const html=fs.readFileSync(path.join(out,'index.html'),'utf8');
  assert.match(html,/<head>/);
  assert.ok(html.indexOf('ios-invites.js')<html.indexOf('ios-config.js'));
  assert.ok(html.indexOf('ios-config.js')<html.indexOf('ios-auth.js'));
  assert.ok(html.indexOf('ios-auth.js')<html.indexOf('ios-shell.js'));
  assert.ok(html.indexOf('ios-shell.js')<html.indexOf('planner.js'));
  assert.match(html,/<script src="planner-profile\.js\?v=\d+" defer><\/script>/);
  for(const file of [
    'index.html','planner.html','planner.js','planner-calendar.js','native-no','ios-shell.js',
    'ios-invites.js','ios-config.js','ios-auth.js','config.js','group-finder.js','group-shortlist.js','planner-profile.js','privacy.html',
  ]) {
    if(file==='native-no')continue;
    assert.ok(fs.existsSync(path.join(out,file)),file+' must be packaged');
  }
  for(const prohibited of ['.github','.git','supabase','preview-service','node_modules','tests','Code.gs','Forge.gs','package.json','capacitor.config.json','native','native/enkai-auth-plugin'])
    assert.equal(fs.existsSync(path.join(out,prohibited)),false,'server or tooling file leaked: '+prohibited);
  assert.match(html,/<title>Enkai Beta/);
  assert.equal(fs.readFileSync(path.join(out,'planner.html'),'utf8'),html,
    'internal planner navigation must keep the native provider guards');
  assert.match(fs.readFileSync(path.join(out,'sao-paulo.html'),'utf8'), /São Paulo Dining Poll/);
  assert.match(fs.readFileSync(path.join(out,'guide-navigation.js'),'utf8'), /'capacitor:' \? 'sao-paulo.html#discover' : 'index.html#discover'/);
  for (const secondary of ['privacy.html','ontario.html','invite/tuju.html']) {
    const page=fs.readFileSync(path.join(out,secondary),'utf8');
    assert.match(page,/<script src="\/ios-invites\.js" defer><\/script>\s*<script src="\/ios-shell\.js" defer>/);
  }
});

test('native sign-in uses the common panel and guards all browser-only providers',()=>{
  const source=fs.readFileSync(path.join(root,'planner.js'),'utf8');
  assert.match(source,/async function getMicrosoftClient\(\) \{\s+if \(window\.EnkaiNativeApp\?\.native\) return;/);
  assert.match(source,/async function resumeMicrosoft\(\) \{\s+if \(window\.EnkaiNativeApp\?\.native\) return;/);
  assert.match(source,/async function startMicrosoft\(linking\) \{\s+if \(window\.EnkaiNativeApp\?\.native\)/);
  assert.match(source,/async function startSignIn\([^\n]+\) \{\s+if \(window\.EnkaiNativeApp\?\.native\)/);
  assert.match(source,/if \(!window\.EnkaiNativeApp\?\.native && !window\.google\?\.accounts\?\.id\)/);
  assert.match(source,/if \(!window\.EnkaiNativeApp\?\.native\) startSignIn\(false, rememberSelected\(\), true, quietFallback\)/);
  for(const file of ['ios-shell.js','ios-auth.js','ios-config.js','ios-invites.js']) {
    const native=fs.readFileSync(path.join(root,'native',file),'utf8');
    assert.doesNotMatch(native,/access_token=|id_token=|Bearer/i);
    assert.doesNotMatch(native,/Native sign-in is being prepared for TestFlight|Open Enkai web version/);
    new vm.Script(native,{filename:file});
  }
  new vm.Script(source,{filename:'planner.js'});
});

test('web execution of native bootstrap makes no authentication changes',()=>{
  const window={};
  for (const name of ['ios-config.js','ios-auth.js','ios-shell.js']) {
    const native=fs.readFileSync(path.join(root,'native',name),'utf8');
    vm.runInNewContext(native,{window},{filename:name});
  }
  assert.equal(window.EnkaiNativeApp,undefined);
});

test('every packaged page loads only local scripts and native dependencies are free of tracker SDKs',()=>{
  const www=path.join(root,'www');
  const files=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry=>{
    const file=path.join(dir,entry.name);
    return entry.isDirectory()?files(file):[file];
  });
  const trackers=/google[-_. ]?analytics|googletagmanager|\bgtag(?:\s*\(|\.js)|GADMobileAds|@segment\/|cdn\.segment\.|segment\.io|analytics-swift|analytics-ios|mixpanel|amplitude|firebase[-_/. ]?analytics|facebook[-_. ]?pixel|connect\.facebook\.net|FBSDKCoreKit|\bfbq\s*\(|hotjar/i;
  const browserProviders=new Set(['https://accounts.google.com/gsi/client','https://cdn.jsdelivr.net/npm/@azure/msal-browser@4.30.0/+esm']);
  for(const file of [...files(www),...files(path.join(root,'native')),path.join(root,'package.json'),path.join(root,'capacitor.config.json')]){
    if(!/\.(html|css|js|json|swift|plist|xcprivacy|m|mm|ts)$/i.test(file))continue;
    const src=fs.readFileSync(file,'utf8');
    assert.doesNotMatch(src,trackers,path.relative(root,file));
    if(file.endsWith('.js')){
      for(const [,url] of src.matchAll(/(?:\bimport\s*\(\s*|\b(?:script|s)\.src\s*=\s*)['"]((?:https?:)?\/\/[^'"]+)/g)){
        assert.ok(['planner.js','app.js'].includes(path.basename(file))&&browserProviders.has(url),
          'Unexpected remote script loader in '+path.relative(root,file));
      }
    }
    if(!file.endsWith('.html')||!/<html\b/i.test(src))continue;
    const policy=src.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/i);
    assert.equal(policy?.[1],"script-src 'self'",path.relative(root,file));
    assert.ok(policy.index<src.search(/<script\b/i),'deny remote scripts before any script runs');
    for(const tag of src.matchAll(/<script\b[^>]*>/gi)){
      const href=/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(tag[0]);
      const localSite='https://app.invalid';
      const source=new URL(href?.[1]||href?.[2]||href?.[3], new URL(path.relative(www,file).replaceAll('\\','/'),localSite));
      assert.equal(source.origin,localSite,path.relative(root,file));
      assert.ok(fs.existsSync(path.join(www,source.pathname)),path.relative(root,file)+' has a missing script');
    }
  }
  const guide=fs.readFileSync(path.join(www,'app.js'),'utf8');
  const setup=guide.slice(guide.indexOf('async function setupGoogle()'), guide.indexOf('google.accounts.id.initialize'));
  assert.match(setup,/if\(location\.protocol==='capacitor:'\)\{[^}]*return;[\s\S]*accounts\.google\.com\/gsi\/client/);
});

test('the packaged layout accounts for portrait and landscape insets and a resized editing viewport',()=>{
  const www=path.join(root,'www');
  const page=fs.readFileSync(path.join(www,'planner.html'),'utf8');
  assert.match(page,/viewport-fit=cover/);
  assert.match(page,/<link rel="stylesheet" href="\/ios-layout\.css">/);
  assert.doesNotMatch(fs.readFileSync(path.join(root,'planner.html'),'utf8'),/ios-layout/);
  const css=fs.readFileSync(path.join(www,'ios-layout.css'),'utf8');
  for(const [selector,expected] of [
    ['header',['top','left','right']],['.dock, .app-dock',['bottom','left','right']],
    ['dialog, #panel, #panel.restaurant-browser',['top','left','right','bottom']],
    ['.pinned-action',['bottom']],['.panel-heading',['top']],['.sticky-actions, .search-footer',['bottom']],
    ['#notice',['bottom','right']],['.toast',['top']],
  ]){
    const start=css.indexOf(selector+' {');
    assert.notEqual(start,-1,selector);
    const rule=css.slice(start,css.indexOf('}',start));
    for(const edge of expected)assert.ok(rule.includes('env(safe-area-inset-'+edge+')'),selector+' '+edge);
  }
  const listeners={},vars=new Map();
  let keyboard=false,scrolled=false;
  const viewport={height:480,offsetTop:20,scale:1,addEventListener:(name,cb)=>listeners[name]=cb};
  const field={matches:()=>true,closest:()=>true,getBoundingClientRect:()=>({top:650,bottom:700}),
    scrollIntoView:()=>{scrolled=true;}};
  const document={activeElement:field,documentElement:{setAttribute:()=>{keyboard=true;},removeAttribute:()=>{keyboard=false;},
    style:{setProperty:(k,v)=>vars.set(k,v),removeProperty:k=>vars.delete(k)}},addEventListener(){}};
  vm.runInNewContext(fs.readFileSync(path.join(www,'ios-layout.js'),'utf8'),{document,window:{innerHeight:800,visualViewport:viewport}});
  listeners.resize();
  assert.ok(keyboard&&scrolled);
  assert.equal(vars.get('--enkai-keyboard-inset'),'300px');
  viewport.height=800; viewport.offsetTop=0; listeners.resize();
  assert.equal(keyboard,false); assert.equal(vars.size,0);
});

test('Capacitor configuration is local and never routes entire app over unapproved remote server',()=>{
  const cfg=JSON.parse(fs.readFileSync(path.join(root,'capacitor.config.json'),'utf8'));
  assert.equal(cfg.webDir,'www');
  assert.match(cfg.appId,/^com\.[a-z0-9.]+$/);
  assert.equal(cfg.server?.url,undefined);
  assert.equal(cfg.server?.cleartext,undefined);
  assert.equal(cfg.loggingBehavior,'none','bridge results must not log authentication callbacks');
});

test('local SPM plugin handles calendar and provider sheets with only the Enkai URL scheme registered',()=>{
  const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
  assert.equal(pkg.dependencies['@enkai/auth-plugin'],'file:native/enkai-auth-plugin');
  const plugin=JSON.parse(fs.readFileSync(path.join(root,'native/enkai-auth-plugin/package.json'),'utf8'));
  assert.equal(plugin.capacitor.ios.src,'ios');
  const swift=fs.readFileSync(path.join(root,'native/enkai-auth-plugin/ios/Sources/EnkaiAuthPlugin/EnkaiAuthPlugin.swift'),'utf8');
  assert.match(swift,/CAPBridgedPlugin/); assert.match(swift,/jsName = "EnkaiAuth"/);
  assert.match(swift,/ASWebAuthenticationSession/); assert.match(swift,/prefersEphemeralWebBrowserSession = false/);
  assert.match(swift,/url\.scheme == "https", let host = url\.host,\s*\["accounts\.google\.com", "login\.microsoftonline\.com"\]\.contains\(host\)/);
  assert.match(swift,/scheme == "enkai"/); assert.match(swift,/scheme == "msauth\.com\.kinhai\.enkai\.beta"/);
  assert.ok(swift.includes('^com\\.googleusercontent\\.apps\\.[0-9]+-[a-z0-9]+$'));
  assert.match(swift,/ASWebAuthenticationSession\(url: url, callbackURLScheme: scheme\)/);
  assert.doesNotMatch(swift,/print\(|NSLog\(|os_log\(/);
  const configure=fs.readFileSync(path.join(root,'scripts/configure-ios.mjs'),'utf8');
  assert.doesNotMatch(configure,/msauth|googleusercontent/);
});
