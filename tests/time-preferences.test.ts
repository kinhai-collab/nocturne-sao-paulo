import { strict as assert } from 'node:assert';
import { timePreferences as p } from '../supabase/functions/_shared/time-preferences.ts';
const now='2026-11-30T02:00:00.000Z'; // Sunday in Los Angeles; Monday in UTC.
const zone='America/Los_Angeles';
const match=(text:string,start:string,z=zone,n=now)=>p.matches(start,z,p.parse(text).constraints,n);

Deno.test('FT2: every day phrase, exclusions, conjunctions, inclusive after and bare-hour PM',()=>{
  const dates=['2026-12-06','2026-11-30','2026-12-01','2026-12-02','2026-12-03','2026-12-04','2026-12-05'];
  for(const [i,day] of ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'].entries()) {
    assert.equal(match(day,dates[i]+'T20:00:00.000Z','UTC'),true);
    assert.equal(match(day+'s',dates[i]+'T20:00:00.000Z','UTC'),true);
    for(const no of ['no','not','except'])assert.equal(match(no+' '+day,dates[i]+'T20:00:00.000Z','UTC'),false);
    for(const [phrase,allowed] of [['weeknights',[1,2,3,4]],['weekdays',[1,2,3,4,5]],['weekends',[5,6,0]]] as const)
      assert.equal(match(phrase,dates[i]+'T20:00:00.000Z','UTC'),allowed.includes(i as never),phrase+day);
  }
  for(const text of ['after 7','after 7pm','after 19:00']) {
    assert.equal(match(text,'2026-12-01T03:00:00.000Z'),true);
    assert.equal(match(text,'2026-12-01T02:59:00.000Z'),false);
  }
  for(const [text,yes,no] of [
    ['before 9','20:59','21:00'], ['by 8','20:00','20:01'], ['after 7:30','19:30','19:29'],
    ['between 6 and 8','18:00','20:01'],['after 12','12:00','11:59'], ['before 7am','06:59','07:00'],
  ]) {
    assert.equal(match(text,'2026-12-01T'+yes+':00.000Z','UTC'),true,text);
    assert.equal(match(text,'2026-12-01T'+no+':00.000Z','UTC'),false,text);
  }
  assert.equal(p.parse('weeknights after 7, no Mondays and before 9').constraints.length,4);
  assert.equal(match('Mondays and Tuesdays','2026-12-01T20:00:00.000Z','UTC'),true);
  assert.equal(match('weeknights, no Mondays','2026-11-30T20:00:00.000Z','UTC'),false);
});

Deno.test('FT2/FT3: dates, local week boundaries, year rollover, unknown fragments and limits',()=>{
  assert.deepEqual(p.week(zone,now,1),{start:'2026-11-30',end:'2026-12-06'});
  assert.deepEqual(p.week('UTC',now,1),{start:'2026-12-07',end:'2026-12-13'});
  assert.equal(match('this week','2026-11-30T07:59:00.000Z'),true);
  assert.equal(match('next week','2026-11-30T08:00:00.000Z'),true);
  assert.equal(match('not this week','2026-11-30T07:59:00.000Z'),false);
  assert.equal(match('not this week','2026-11-30T08:00:00.000Z'),true);
  assert.equal(match('after December 1','2026-12-02T08:00:00.000Z'),true);
  assert.equal(match('after December 1','2026-12-01T07:59:00.000Z'),false);
  assert.equal(match('before December 1','2026-12-01T07:59:00.000Z'),true);
  assert.deepEqual(p.week(zone,'2026-12-31T18:00:00Z',1),{start:'2027-01-04',end:'2027-01-10'});
  assert.deepEqual(p.parse('weekends, bring a llama').unknown,['bring a llama']);
  assert.equal(p.parse('bring a llama').constraints.length,0);
  assert(p.parse('x'.repeat(201)).error);
  assert.equal(p.parse(Array(11).fill('after 7').join(',')).constraints.length,10);
  for(const bad of ['after 25','before 7:99','between 9 and 6','after February 31'])assert.equal(p.parse(bad).constraints.length,0,bad);
});

Deno.test('FT2: DST uses each instant’s destination wall start, including both fall-back occurrences',()=>{
  assert.equal(match('after 3am','2026-03-08T09:59:00.000Z',zone,'2026-03-01T00:00:00Z'),false);
  assert.equal(match('after 3am','2026-03-08T10:00:00.000Z',zone,'2026-03-01T00:00:00Z'),true);
  for(const start of ['2026-11-01T08:30:00.000Z','2026-11-01T09:30:00.000Z']) {
    assert.equal(match('after 1:30am, before 2am',start),true);
    assert.equal(match('weekends',start),true);
  }
});

Deno.test('AC3: deterministic randomized reasons never interpolate names, arbitrary labels or comparisons',()=>{
  let seed=7321;
  const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
  for(let i=0;i<2000;i++) {
    const name='PRIVATE_NAME_'+random(), label=name+' everyone most people works for only option earliest first 8 guests';
    const start=new Date(Date.UTC(2026,random()%12,1+random()%28,random()%24,random()%60)).toISOString();
    const constraints=[{kind:'time',op:'after',value:random()%1440,label}, {kind:'date',label,name}];
    const scope=['next-week','weekends','weeknights','skip'][random()%4];
    const reasons=p.reasons(start,zone,constraints,scope,now);
    assert.doesNotMatch(reasons.join(' '),/everyone|most|works for|only option|earliest|first|\b\d+\s*(people|guests|members|answers)|PRIVATE_NAME|calendars?|votes?|busy|free|available/i);
    assert(!reasons.join(' ').includes(name));
    assert.deepEqual(p.reasons(null,zone,constraints,'next-week',now),[]);
    assert.deepEqual(reasons,p.reasons(start,zone,constraints,scope,now));
  }
});
