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
  for(const file of [
    'index.html','planner.html','planner.js','planner-calendar.js','native-no','ios-shell.js',
    'ios-invites.js','ios-config.js','ios-auth.js','config.js','group-finder.js','group-shortlist.js','privacy.html',
  ]) {
    if(file==='native-no')continue;
    assert.ok(fs.existsSync(path.join(out,file)),file+' must be packaged');
  }
  for(const prohibited of ['.github','.git','supabase','preview-service','node_modules','tests','Code.gs','Forge.gs','package.json','capacitor.config.json','native','native/enkai-auth-plugin'])
    assert.equal(fs.existsSync(path.join(out,prohibited)),false,'server or tooling file leaked: '+prohibited);
  assert.match(html,/<title>Enkai Beta/);
  assert.equal(fs.readFileSync(path.join(out,'planner.html'),'utf8'),html,
    'internal planner navigation must keep the native provider guards');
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
  assert.match(source,/if \(!window\.EnkaiNativeApp\?\.native\) startSignIn\(false, false, true\)/);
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
