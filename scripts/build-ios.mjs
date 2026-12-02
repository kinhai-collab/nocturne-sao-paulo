/**
 * Enkai native asset builder.
 * Copies only public web assets; no database code, GitHub metadata, credentials,
 * build artifacts, or third-party server functions enter the iOS bundle.
 */
import { readdir, mkdir, cp, copyFile, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve, extname } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const out = join(root, 'www');
const allowed = new Set(['.html', '.js', '.css']);
const directories = ['assets', 'invite'];
const required = ['planner.html','planner.js','planner-mobile.js','config.js',
  'group-finder.js','group-shortlist.js','invitation-sharing.js'];
await rm(out, {recursive:true,force:true});
await mkdir(out,{recursive:true});
const entries=await readdir(root,{withFileTypes:true});
let copied=0;
for(const entry of entries) {
  if(!entry.isFile() || !allowed.has(extname(entry.name))) continue;
  await copyFile(join(root,entry.name),join(out,entry.name));
  copied++;
}
for(const name of directories) {
  await cp(join(root,name),join(out,name),{recursive:true,force:true,
    filter:src=>!src.split(/[/\\]/).some(part=>part==='.git'||part==='node_modules')});
}
for(const name of required) {
  if(!entries.some(entry=>entry.name===name && entry.isFile()))
    throw Error('Missing Enkai runtime file: '+name);
}
let html=await readFile(join(root,'planner.html'),'utf8');
if(!html.includes('<head>')||!html.includes('<script src="planner.js?'))
  throw Error('Planner HTML has changed; review native entrypoint injection');
const anchor=/<script src="planner\.js\?[^"]+" defer><\/script>/;
if(!anchor.test(html))throw Error('Cannot find main planner script');
// The browser and edge share this public parser. Package only that file.
const parser='supabase/functions/_shared/time-preferences.js';
if (!html.includes(parser)) throw Error('Cannot find the shared time preference parser');
await copyFile(join(root,parser),join(out,'time-preferences.js'));
html=html.replace(parser,'time-preferences.js');
html=html.replace(anchor,'<script src="ios-invites.js" defer></script>\n' +
  '<script src="ios-config.js" defer></script>\n' +
  '<script src="ios-auth.js" defer></script>\n' +
  '<script src="ios-shell.js" defer></script>\n$&');
html=html.replace('<title>Enkai · Meal planner</title>',
  '<title>Enkai Beta · Meal planner</title>');
// The native entry point occupies index.html. Keep the website's São Paulo
// guide reachable from Discover under its own local filename.
await copyFile(join(root,'index.html'),join(out,'sao-paulo.html'));
await writeFile(join(out,'index.html'),html);
// Internal Home/guide links use planner.html too; both native entrypoints must
// bootstrap system authentication before planner.js can choose a provider.
await writeFile(join(out,'planner.html'),html);
// A warm invite can also arrive while a bundled guide or privacy page is open.
const inviteScripts='<script src="/ios-invites.js" defer></script>\n<script src="/ios-shell.js" defer></script>';
for (const dir of [out, join(out,'invite')]) {
  for (const name of await readdir(dir)) {
    if (extname(name) !== '.html' || (dir === out && ['index.html','planner.html'].includes(name))) continue;
    const path=join(dir,name);
    const page=await readFile(path,'utf8');
    if (page.includes('</html>')) await writeFile(path,page.replace(/<\/(?:body|html)>/,inviteScripts+'\n$&'));
  }
}
await copyFile(join(root,'native','ios-invites.js'),join(out,'ios-invites.js'));
for (const name of ['ios-config.js', 'ios-auth.js', 'ios-shell.js'])
  await copyFile(join(root,'native',name),join(out,name));
await copyFile(join(root,'native','ios-layout.css'),join(out,'ios-layout.css'));
await copyFile(join(root,'native','ios-layout.js'),join(out,'ios-layout.js'));
// Apply to every interactive document, including guide and invitation pages.
// script-src also covers dynamic imports, JSONP and scripts created at runtime.
for (const dir of [out,join(out,'invite')]) {
  for (const name of await readdir(dir)) {
    if (extname(name) !== '.html') continue;
    const path=join(dir,name);
    let page=await readFile(path,'utf8');
    if (!/<html\b/i.test(page)) continue; // Search verification text file.
    const charset=/<meta charset="utf-8">/i;
    if (!charset.test(page) || !/<meta name="viewport" content="[^"]+">/i.test(page))
      throw Error('Unexpected native HTML metadata in '+name);
    page=page.replace(charset, '$&\n<meta http-equiv="Content-Security-Policy" content="script-src \'self\'">')
      .replace(/(<meta name="viewport" content=")([^"]+)(")/i, (_,start,content,end)=>
        start+content+(content.includes('viewport-fit=cover')?'':', viewport-fit=cover')+end);
    const layout='<link rel="stylesheet" href="/ios-layout.css"><script src="/ios-layout.js" defer></script>';
    page=page.includes('</head>')?page.replace('</head>',layout+'</head>'):
      page.replace(/<(body|main)\b/,layout+'\n<$1');
    await writeFile(path,page);
  }
}
const result=await readFile(join(out,'index.html'),'utf8');
if(!result.includes('<script src="ios-shell.js" defer></script>') ||
  result.indexOf('ios-shell.js')>result.indexOf('planner.js'))
  throw Error('Native auth guard must load before main planner');
console.log('Enkai iOS public bundle prepared: '+copied+' top-level files, plus '+directories.join(', '));
console.log('Native system sign-in packaged; provider registration and backend deployment are separate.');
