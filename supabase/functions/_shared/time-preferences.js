'use strict';

// One deterministic core for the browser preview and the edge. All relative
// dates use an explicit reference instant, never the device's local time zone.
globalThis.EnkaiTimePreferences = (() => {
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const months = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  const dayPattern = '(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?';
  const hourPattern = '(?:\\d{1,2}(?::\\d{2})?\\s*(?:am|pm)?)';
  function local(instant, zone) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23' }).formatToParts(new Date(instant)).map(p => [p.type,p.value]));
    const date = `${p.year}-${p.month}-${p.day}`;
    return { date, year:Number(p.year), weekday:new Date(date+'T12:00:00Z').getUTCDay(), minutes:Number(p.hour)*60+Number(p.minute) };
  }
  const addDays = (date, n) => new Date(Date.parse(date+'T12:00:00Z') + n*86400000).toISOString().slice(0,10);
  function week(zone, now, offset = 0) {
    const p = local(now, zone), start = addDays(p.date, -((p.weekday+6)%7) + offset*7);
    return { start, end:addDays(start,6) };
  }
  function hour(text) {
    const m = /^(\d{1,2})(?::([0-5]\d))?\s*(am|pm)?$/.exec(text);
    if (!m) return null;
    let h = Number(m[1]);
    if (m[3]) { if (h<1 || h>12) return null; h = h%12 + (m[3]==='pm'?12:0); }
    else { if (h>23) return null; if (h>=1 && h<=11) h+=12; }
    return h*60+Number(m[2]||0);
  }
  function clock(minutes) {
    const h = Math.floor(minutes/60), m=minutes%60;
    return `${h%12||12}${m?':'+String(m).padStart(2,'0'):''} ${h<12?'AM':'PM'}`;
  }
  function parse(text) {
    if (typeof text!=='string' || text.length>200) return { constraints:[], unknown:[], error:'Use at most 200 characters.' };
    const constraints=[], unknown=[];
    // Protect the conjunction inside a range before splitting phrase joins.
    const source=text.replace(new RegExp('\\bbetween\\s+('+hourPattern+')\\s+and\\s+('+hourPattern+')','gi'), (_,a,b)=>`between ${a} ~ ${b}`);
    const fragments=source.split(/,|\band\b/i).map(s=>s.trim()).filter(Boolean);
    for (const fragment of fragments) {
      let rest=fragment;
      while (rest) {
        let m, c;
        const normalized=rest.toLowerCase();
        if ((m=new RegExp('^(no|not|except)\\s+('+dayPattern+')\\b').exec(normalized))) {
          const day=days.findIndex(d=>m[2].startsWith(d.toLowerCase())); c={kind:'excludeDay',day,label:'No '+days[day]+'s'};
        } else if ((m=/^(weeknights|weekdays|weekends)\b/.exec(normalized))) {
          c={kind:'days',days:m[1]==='weeknights'?[1,2,3,4]:m[1]==='weekdays'?[1,2,3,4,5]:[5,6,0],label:m[1]};
        } else if ((m=new RegExp('^('+dayPattern+')\\b').exec(normalized))) {
          const day=days.findIndex(d=>m[1].startsWith(d.toLowerCase())); c={kind:'days',days:[day],label:days[day]+'s'};
        } else if ((m=/^(not this week|this week|next week)\b/.exec(normalized))) {
          c={kind:'week',offset:m[1]==='next week'?1:0,exclude:m[1]==='not this week',label:m[1]};
        } else if ((m=new RegExp('^(after|before)\\s+('+months.join('|')+')\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b').exec(normalized))) {
          const month=months.indexOf(m[2])+1, day=Number(m[3]);
          if (day>=1 && day<=new Date(Date.UTC(2000,month,0)).getUTCDate()) c={kind:'date',op:m[1],month,day,label:`${m[1]} ${m[2]} ${day}`};
        } else if ((m=new RegExp('^between\\s+('+hourPattern+')\\s*~\\s*('+hourPattern+')(?![\\w:])').exec(normalized))) {
          const min=hour(m[1]),max=hour(m[2]);
          if(min!==null && max!==null && min<=max) c={kind:'time',op:'between',min,max,label:`Between ${clock(min)} and ${clock(max)}`};
        } else if ((m=new RegExp('^(after|before|by)\\s+('+hourPattern+')(?![\\w:])').exec(normalized))) {
          const value=hour(m[2]); if(value!==null) c={kind:'time',op:m[1],value,label:`${m[1]} ${clock(value)}`};
        }
        if (!c) { unknown.push(rest.replace(' ~ ',' and ')); break; }
        if (constraints.length===10) { unknown.push(rest.replace(' ~ ',' and ')); break; }
        constraints.push(c); rest=rest.slice(m[0].length).trim();
      }
    }
    return { constraints, unknown };
  }
  function matches(start, zone, constraints, now) {
    const p=local(start,zone);
    // Positive day phrases form a union ("Monday and Tuesday"). Other
    // restrictions intersect; excluded days always take precedence.
    const includes=constraints.filter(c=>c.kind==='days');
    if(includes.length && !includes.some(c=>c.days.includes(p.weekday))) return false;
    return constraints.every(c=>{
      if(c.kind==='excludeDay') return p.weekday!==c.day;
      if(c.kind==='skip') return start!==c.start;
      if(c.kind==='time') return c.op==='after'?p.minutes>=c.value:c.op==='before'?p.minutes<c.value:c.op==='by'?p.minutes<=c.value:p.minutes>=c.min&&p.minutes<=c.max;
      if(c.kind==='week') { const w=week(zone,now,c.offset); const inside=p.date>=w.start&&p.date<=w.end; return c.exclude?!inside:inside; }
      if(c.kind==='date') {
        const limit=`${local(now,zone).year}-${String(c.month).padStart(2,'0')}-${String(c.day).padStart(2,'0')}`;
        return c.op==='after'?p.date>=limit:p.date<limit;
      }
      return true;
    });
  }
  function scopeConstraints(scope, skip) {
    if(scope==='next-week') return [{kind:'week',offset:1,exclude:false,label:'next week'}];
    if(scope==='weekends'||scope==='weeknights') return parse(scope).constraints;
    if(scope==='skip' && typeof skip==='string') return [{kind:'skip',start:skip,label:'Skip this time'}];
    return [];
  }
  function filterOptions(times, zone, saved, scope, skip, now) {
    const extra=scopeConstraints(scope,skip);
    // Separate evaluation keeps a quick reply restrictive even when saved
    // preferences already contain a positive day selection.
    return times.filter(t=>matches(t,zone,saved,now)&&matches(t,zone,extra,now));
  }
  function reasons(start, zone, saved, scope, now) {
    if(!start) return [];
    const p=local(start,zone), result=[`It's a ${days[p.weekday]}`];
    // Never interpolate request text, labels, names, ballots or calendar data.
    const after=saved.find(c=>c.kind==='time'&&c.op==='after'&&Number.isInteger(c.value)&&c.value>=0&&c.value<1440);
    if(after) result.push(`Starts at ${clock(p.minutes)}, after ${clock(after.value)}`);
    if(scope==='next-week') result.push('In next week');
    else if(saved.some(c=>c.kind==='week'||c.kind==='date')) result.push('In the dates you asked for');
    result.push('One of your proposed options');
    return result;
  }
  return { parse, matches, filterOptions, scopeConstraints, reasons, week, local };
})();
