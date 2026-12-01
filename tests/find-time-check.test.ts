import { strict as assert } from 'node:assert';
import { agentCheck } from '../supabase/functions/_shared/agent-check.ts';
import { timePreferences as p } from '../supabase/functions/_shared/time-preferences.ts';
import { runMatcher, optionsVersion } from '../supabase/functions/_shared/scheduling.ts';
const times=['2026-12-11T20:00:00.000Z','2026-12-04T20:00:00.000Z','2026-12-08T20:00:00.000Z','2026-12-07T20:00:00.000Z','2026-12-08T18:00:00.000Z','2026-12-13T20:00:00.000Z'];
function fixture(text='after 7, no Mondays', yes=4, veto=false) {
  const calls:any[]=[], seen:any[]=[], busy:any[]=[];
  const participants=['host','a','b','c','d'].map((memberRef,i)=>({memberRef,times:i<yes&&!(veto&&i===0)?[...times]:[]}));
  const inputs={owner:'host',participants,times:[...times],timeZone:'UTC',duration:90,input_rev:4,checkedAt:'2026-11-30T18:00:00Z',constraints:p.parse(text).constraints,preferenceText:text};
  const db={rpc:async(name:string,args:any)=>{
    calls.push({name,args});
    if(name==='meal_agent_begin'){assert.equal(args.read_only,true);return {data:structuredClone(inputs)};}
    if(name==='meal_agent_count')return {data:{tryId:'try'}};
    assert.equal(name,'meal_agent_finish');
    return {data:{agentResult:{status:args.status,proposedTime:args.proposed_time,optionsVersion:args.options_hash}}};
  }};
  const dependencies={busyCheck:async(_:any,ref:string)=>{busy.push(ref);return null;},matcher:async(c:any,d:any,r:any)=>{
    seen.push({c:structuredClone(c),r:[...r],refs:d.map((v:any)=>v.memberRef)});
    return await runMatcher(c,d,r);
  }};
  return {db,inputs,calls,seen,busy,dependencies};
}

Deno.test('FT4/AC1: exactly filtered options reach the unchanged matcher, in saved order, for every reply',async()=>{
  for(const [scope,indexes] of [[undefined,[0,1,2,5]],['next-week',[0,2,5]],['weekends',[0,1,5]],['weeknights',[2]],['skip',[1,2,5]]] as const) {
    const f=fixture();
    const before=structuredClone(f.inputs.participants);
    const result=await agentCheck(f.db,'host','meal',{scope,skip:times[0]},f.dependencies);
    assert.equal(result.agentResult?.status,'works');
    assert.deepEqual(f.seen[0],{c:indexes.map(i=>({start:times[i],durationMinutes:90,timeZone:'UTC'})),r:['host'],refs:['host','a','b','c','d']});
    assert.deepEqual(f.inputs.participants,before,'Ballots stay untouched');
    assert.equal(f.calls.filter(c=>c.name==='meal_agent_count').length,1);
    const finish=f.calls.at(-1).args;
    assert.equal(finish.options_hash,await optionsVersion(times.map(start=>({start,durationMinutes:90,timeZone:'UTC'}))));
    assert(finish.reasons.length>0);
    assert.equal(f.calls[1].args.request.scope,scope||'');
  }
});

Deno.test('FT4/AC2: unchanged two-thirds threshold and owner veto; new times need their own ticks',async()=>{
  for(const [yes,veto] of [[3,false],[5,true],[4,false]] as const) {
    const f=fixture('weeknights',yes,veto);
    const r=await agentCheck(f.db,'host','meal',{},f.dependencies);
    assert.equal(r.agentResult?.status,yes===4?'works':'none');
    if(yes!==4)assert.deepEqual(f.calls.at(-1).args.reasons,[]);
  }
  const f=fixture();
  f.inputs.times=['2026-12-10T20:00:00.000Z'];
  assert.equal((await agentCheck(f.db,'host','meal',{},f.dependencies)).agentResult?.status,'none');
});

Deno.test('FT5/AC2: empty preferences or quick scope never counts, invokes matcher or reads calendars',async()=>{
  for(const scope of [undefined,'next-week','weekends','weeknights','skip']) {
    const f=fixture('after 7, before 6');
    const r=await agentCheck(f.db,'host','meal',{scope,skip:times[0]},f.dependencies);
    assert.equal(r.agentResult?.status,'no_match');
    assert.deepEqual(f.calls.map(c=>c.name),['meal_agent_begin']);
    assert.deepEqual(f.seen,[]);assert.deepEqual(f.busy,[]);
  }
  const f=fixture('weeknights');
  assert.equal((await agentCheck(f.db,'host','meal',{scope:'weekends'},f.dependencies)).agentResult?.status,'no_match','Saved day constraints intersect the quick scope');
});
