const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {baseMeal, renderDinner} = require('./helpers/dinner-render.cjs');

const lunch = baseMeal({selectedTime:'2026-12-17T20:30:00Z', timeZone:'America/Los_Angeles',
  restaurant:'Cedar', location:'San Jose', venues:[{name:'Cedar', address:'1420 The Alameda, San Jose'}]});

test('the detail type scale reserves its single largest size for the hero clock', () => {
  const css = fs.readFileSync('planner.css', 'utf8');
  const scope = css.match(/#panel:has\(\.dinner-detail\)\s*\{([^}]+)\}/)[1];
  const sizes = [...scope.matchAll(/--detail-t\d:\s*(\d+)px/g)].map(match => Number(match[1]));
  assert.deepEqual(sizes, [30,17,13]);
  const largeText = [...css.matchAll(/([^{}]+)\{[^{}]*var\(--detail-t1\)[^{}]*\}/g)];
  assert.deepEqual(largeText.map(match => match[1].trim()), ['.dinner-detail .dinner-glance-date']);
});

test('the hero has one meal heading, the destination date and time, and the selected street address', () => {
  const html = renderDinner(lunch);
  assert.equal((html.match(/<h2\b/g) || []).length, 1);
  assert.match(html, /dinner-hero-copy.*?<h2 id="panel-title">Lunch · Cedar<\/h2>.*?<span>Thursday, Dec 17<\/span> <span>12:30 PM<\/span>.*?data-calendar-dinner/s);
  assert.match(html, /dinner-place-name">Cedar<\/h3><p>1420 The Alameda, San Jose<\/p>/);
  assert.match(renderDinner({...lunch,title:'Team catch-up'}), /<h2 id="panel-title">Lunch · Team catch-up<\/h2>/);
});

test('a plan without a photo or time has a cuisine fallback, generic date and one date line', () => {
  const html = renderDinner({...lunch, selectedTime:null, restaurant:'Cedar Sushi', organizer:true});
  assert.match(html, /class="dinner-detail-photo" style="--cuisine-color:#[\da-f]{6}"><span class="detail-cuisine-tile" aria-hidden="true">🍣<\/span><\/div>/u);
  assert.match(html, /data-dinner-date><span>Date to be decided<\/span><\/p>/);
  assert.match(html, /<h2 id="panel-title">Date · Cedar Sushi<\/h2>/);
  assert.match(html, /data-action="cancel-dinner">Cancel date<\/button>/);
});

test('host actions and disclosures are distinct from the guest’s three native RSVP segments', () => {
  const host = renderDinner({...lunch, organizer:true});
  assert.match(host, /<details class="organizer-details"><summary aria-expanded="false">Edit plan<\/summary>/);
  assert.match(host, /class="[^"]*dinner-action pinned-action"[^>]*>.*?data-action="share">Share invitation<\/button><button[^>]*data-action="cancel-dinner">Cancel lunch<\/button>/s);
  assert.doesNotMatch(host, /class="rsvp-options"/);

  const guest = renderDinner({...lunch, organizer:false, myVote:{attendance:'maybe'}});
  const bar = guest.match(/<div class="sticky-actions pinned-action">(.*?)<\/div><\/form>/s)[1];
  const segments = [...bar.matchAll(/<input type="radio" name="attendance" value="([^"]+)"([^>]*?) required>/g)];
  assert.deepEqual(segments.map(match => match[1]), ['going','maybe','declined']);
  assert.deepEqual(segments.map(match => match[2].includes('checked')), [false,true,false]);
  assert.match(bar, /<\/fieldset><button class="primary" type="submit">Save RSVP<\/button>/);
  assert.doesNotMatch(guest, /organizer-details|data-action="(?:share|cancel-dinner)"/);
});
