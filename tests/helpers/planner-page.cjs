const fs = require('node:fs');
const vm = require('node:vm');

function storage() {
  const values = new Map();
  return {values, get length(){return values.size;}, key:index=>[...values.keys()][index] ?? null,
    getItem:key=>values.get(key) ?? null, setItem:(key,value)=>values.set(key,value),
    removeItem:key=>values.delete(key)};
}

function surface() {
  const listeners = new Map();
  return {innerHTML:'', querySelector:()=>null, querySelectorAll:()=>[],
    addEventListener(type, callback) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(callback);
    },
    emit(type, event) { for (const callback of listeners.get(type) || []) callback(event); }};
}

async function plannerPage(reply = async () => Response.json({ok:true}), options = {}) {
  const root = surface(), panel = surface(), document = surface(), window = surface();
  const notice = {}, dialogNotice = {scrollIntoView() {}}, accountButton = {};
  const location = new URL(options.url || 'https://app.example/planner.html'), requests = [];
  const localStorage = options.localStorage || storage(), sessionStorage = options.sessionStorage || storage();
  const confirm = {disabled:true}, input = {value:'', name:'confirmation', matches:()=>false};
  const form = {dataset:{form:'delete-account'}, elements:{confirmation:input},
    querySelector: selector => selector === '[type=submit]' ? confirm : null};
  input.form = form;
  Object.assign(panel, {open:false, showModal(){this.open=true;}, close(){this.open=false;},
    querySelector: selector => selector === '.dialog-notice' ? dialogNotice
      : selector === '[data-deleting-account]' && form.dataset.deletingAccount ? form : null,
    querySelectorAll: selector => selector === 'button, input' ? [confirm,input] : []});
  Object.assign(document, {body:{dataset:{}},
    querySelector: selector => ({'#planner':root,'#panel':panel,'#notice':notice,'[data-view=settings]':accountButton}[selector] || null)});
  window.POLL_CONFIG = {endpoint:'https://example.invalid/functions/v1/',pollId:'test-poll'};
  window.ENKAI_VENUES = [{id:'old-place',savedKey:'mesa-favorites',name:'Old place',location:'Toronto'}];
  const renders = [];
  Object.defineProperty(root, 'innerHTML', {get: () => renders.at(-1) || '', set: html => renders.push(html)});
  const updateLocation = (_, __, url) => {location.href = url.href;};
  const context = vm.createContext(Object.assign(window, {document,window,location,history:{replaceState:updateLocation, pushState:updateLocation},
    URL, URLSearchParams, Response, localStorage, sessionStorage, structuredClone, TextEncoder, TextDecoder, Intl, Date, btoa, atob,
    setTimeout:()=>1, clearTimeout(){}, setInterval:()=>1, clearInterval(){}, crypto:options.crypto || require('node:crypto').webcrypto,
    fetch: async (_,options) => {
      const body = JSON.parse(options.body);
      requests.push({body,authorization:options.headers.Authorization});
      return reply(body, root.innerHTML);
    }}));
  options.prepare?.({root, panel, document, window});
  for (const file of ['meal-name.js','meal-time.js','invitation-sharing.js','dinner-state.js','planner-calendar.js','planner-mobile.js','planner-social.js','planner-notifications.js',
    'planner-private.js','planner-profile.js','planner.js','group-finder.js']) {
    const source = fs.readFileSync(file, 'utf8');
    vm.runInContext(options.stubImports?.(file, source) ?? source, context, {filename:file});
  }
  const run = code => vm.runInContext(code, context);
  if (!options.duringBoot) await run('initialSignIn');
  function click(action, id) {
    document.emit('click',{target:{closest:selector=>selector==='button' ? {dataset:{action, id}} : null}});
  }
  function open() { click('delete-account'); }
  function type(value) { input.value=value; panel.emit('input',{target:input}); }
  function submit() { panel.emit('submit',{target:form,preventDefault(){}}); }
  function signIn() { run("credential='session-A'; view='settings'; render()"); }
  return {document,window,renders,open,click,type,submit,signIn,run,panel,confirm,form,root,notice,dialogNotice,location,requests,localStorage,sessionStorage};
}

module.exports = {plannerPage, storage};
