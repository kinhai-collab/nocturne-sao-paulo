const {test} = require('node:test');
const assert = require('node:assert/strict');
const {baseMeal, dashboardHarness, dinnerHarness, first} = require('./helpers/dinner-render.cjs');

test('restaurant keywords produce labeled cuisine tiles with a readable color', () => {
  const h = dashboardHarness();
  const cases = {
    japanese: ['Japanese', 'Sushi', 'Ramen', 'Izakaya', 'Omakase', 'Yakitori'],
    korean: ['Korean', 'Korean BBQ'],
    chinese: ['Chinese', 'Dim Sum', 'Dumpling', 'Noodle'],
    thai: ['Thai'], vietnamese: ['Vietnamese', 'Phở'], indian: ['Indian'],
    italian: ['Italian', 'Pizza', 'Pasta', 'Osteria', 'Trattoria'],
    mexican: ['Mexican', 'Taqueria', 'Taco'], french: ['French', 'Bistro', 'Brasserie'],
    steakhouse: ['Steakhouse', 'Grill', 'Churrasco', 'BBQ'], seafood: ['Seafood', 'Oyster'],
    burger: ['Burger'], cafe: ['Café', 'Coffee', 'Bakery', 'Brunch'],
    bar: ['Bar', 'Pub', 'Wine', 'Cocktail'], vegetarian: ['Vegetarian', 'Vegan'],
    mediterranean: ['Mediterranean', 'Greek', 'Middle Eastern'],
    dinner: ['Barton Hall', 'Unknown restaurant'],
  };
  for (const [key, names] of Object.entries(cases)) {
    for (const name of names) {
      const meal = Object.freeze({restaurant: name + ' House', title: 'Potluck'});
      const tile = h.cuisineFor(meal);
      assert.equal(tile.key, key, name);
      assert.ok(tile.label && tile.emoji, name);
      assert.match(tile.color, /^#[a-f\d]{6}$/i, name);
      const [r,g,b] = tile.color.slice(1).match(/../g).map(value => {
        const s = parseInt(value, 16) / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      assert.ok(1.05 / (0.05 + r * 0.2126 + g * 0.7152 + b * 0.0722) >= 4.5, name);
    }
  }
  for (const [name, key] of [['Sushi Bar','japanese'], ['Oyster Bar','seafood'], ['Thai Noodle Bar','thai'],
    ['Greek Grill','mediterranean'], ['Taco Bar','mexican'], ['Irish Pub','bar']]) {
    assert.equal(h.cuisineFor({restaurant:name}).key, key, name);
  }
  assert.equal(h.cuisineFor({restaurant:'The Blue Room'}, {cuisine:'French'}).key, 'french');
});

test('home uses title or location only when no restaurant has been chosen', () => {
  const h = dashboardHarness();
  for (const field of ['title', 'location']) for (const value of ['home', 'potluck', 'cook', 'my place', 'backyard']) {
    assert.equal(h.cuisineFor({[field]: value}).key, 'home', value);
  }
  assert.equal(h.cuisineFor({title:'Home', restaurant:'Oyster House'}).key, 'seafood');
  const fallback = h.cuisineFor({});
  assert.equal(fallback.key, 'dinner');
  assert.match(fallback.emoji, /🍽/u);
});

test('dinnerWhenParts uses the destination day and clock across midnight and DST', () => {
  const h = dashboardHarness();
  const parts = overrides => ({...h.dinnerWhenParts(baseMeal(overrides))});
  assert.deepEqual(parts({selectedTime:'2025-12-20T17:00:00Z'}), {
    date:'Sat, Dec 20', time:'12:00 PM', full:'Sat, Dec 20 · 12:00 PM',
  });
  assert.equal(parts({selectedTime:'2026-12-07T07:59:00Z', timeZone:'America/Los_Angeles'}).full,
    'Sun, Dec 6 · 11:59 PM');
  assert.equal(parts({selectedTime:'2026-03-08T07:30:00Z', timeZone:'', location:'Toronto'}).full,
    'Sun, Mar 8 · 3:30 AM');
  assert.deepEqual(parts({selectedTime:null}), {date:'Date to be decided', time:'', full:'Date to be decided'});
});

test('the avatar stack counts Going separately from host-only invitations and shows overflow after five', () => {
  const h = dashboardHarness();
  const attendees = ['Jo', 'Kim', 'Ash', 'Rae', 'Lou'].map(name => ({name, attendance:'going'}));
  const meal = baseMeal({organizer:true, selectedTime:first, restaurant:'Sushi House',
    guests:['Pat', 'Finn'], attendanceResponses:[...attendees,
      {name:'Hidden maybe', attendance:'maybe'}, {name:'Hidden decline', attendance:'declined'}],
    attending:['Manual list']});
  const host = h.goingSummary(meal);
  assert.deepEqual([host.going, host.invited, host.avatars.length], [6, 2, 8]);
  assert.deepEqual(Array.from(host.avatars, person => person.status), ['Host', ...attendees.map(() => 'Going'), 'Invited', 'Invited']);
  const labels = [];
  h.socialPersonLabel = name => { labels.push(name); return name; };
  assert.match(h.dinnerAvatarRow(host), />\+3</);
  assert.deepEqual(labels, ['Chloe', 'Jo', 'Kim', 'Ash', 'Rae']);
  assert.doesNotMatch(h.dinnerAvatarRow(h.goingSummary({...meal, guests:[], attendanceResponses:attendees.slice(0,4)})), /\+\d/);

  const guest = h.goingSummary({...meal, organizer:false});
  assert.deepEqual([guest.going, guest.invited, guest.avatars.length], [6, 0, 6]);
  assert.doesNotMatch(JSON.stringify(guest), /Hidden|Manual|Pat|Finn/);
  assert.deepEqual(Array.from(h.goingSummary({...meal, selectedTime:null, organizer:false}).avatars, p => p.status), ['Host']);
  const removedHost = h.goingSummary({...meal, hostRemoved:true, attendanceResponses:[{name:'Stale', attendance:'going', needsReconfirmation:true}]});
  assert.deepEqual([removedHost.going, removedHost.invited, removedHost.avatars.length], [0, 0, 0]);
});

test('Who counts and dots use only this viewer’s roster, including after loss of host access', () => {
  const host = baseMeal({organizer:true, hostName:'Kim Lee', selectedTime:first, restaurant:'Sushi House',
    guests:['Typed invitee'], attending:['Manual attendee'], attendanceResponses:[
      {name:'Visible guest', attendance:'going', profileHandle:'known'},
      {name:'Private maybe', attendance:'maybe'}, {name:'Private decline', attendance:'declined'},
      {name:'Reconfirming guest', attendance:'going', needsReconfirmation:true},
    ]});
  const context = dinnerHarness(host);
  const roster = {dinnerTargets:[
    {name:'Visible guest', handle:'known', status:'Joined'},
    {name:'Private target', handle:'other', status:'Joined'},
    {name:'Declined invitation', status:'Can’t make it'},
  ]};
  const copy = {};
  const detail = {querySelector:selector => ({'.dinner-who-copy':copy,'.dinner-roster':roster})[selector]};
  context.paintDinnerRoster(detail, roster, context.dinnerRosterPeople(host, roster.dinnerTargets));
  assert.match(copy.innerHTML, /5 people · 2 going/);
  assert.match(copy.innerHTML, /Kim hosting · 2 waiting · 1 declined/);
  assert.deepEqual([...copy.innerHTML.matchAll(/data-rsvp="(\w+)"/g)].map(match => match[1]),
    ['going','going','waiting','declined','waiting']);
  assert.doesNotMatch(copy.innerHTML + roster.innerHTML, /Private maybe|Private decline|Manual attendee|Reconfirming guest/);
  const guest = {...host, organizer:false};
  context.repaintDinnerRoster(detail, host, guest);
  assert.equal(roster.dinnerTargets, undefined);
  assert.match(copy.innerHTML, /2 people · 2 going/);
  assert.equal((copy.innerHTML.match(/data-rsvp="going"/g) || []).length, 2);
  assert.doesNotMatch(copy.innerHTML + roster.innerHTML, /waiting|declined|maybe|Private|Typed invitee|Declined invitation|Manual attendee|Reconfirming guest/);
  const poll = context.dinnerWhoMarkup({...guest, selectedTime:null});
  assert.match(poll, /1 person · 1 going/);
  assert.doesNotMatch(poll, /Visible guest/);
});
