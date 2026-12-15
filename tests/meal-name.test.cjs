const {test} = require('node:test');
const assert = require('node:assert/strict');
const {mealName, planTitle} = require('../meal-name.js');

for (const [day, time, expected] of [
  [14, '05:59', 'Late-night snack'], [14, '06:00', 'Breakfast'], [14, '08:59', 'Breakfast'],
  [14, '09:00', 'Brunch'], [14, '10:59', 'Brunch'], [14, '11:00', 'Lunch'],
  [14, '14:59', 'Lunch'], [14, '15:00', 'Early supper'], [14, '17:59', 'Early supper'],
  [14, '18:00', 'Dinner'], [14, '20:59', 'Dinner'], [14, '21:00', 'Late-night snack'],
  [14, '23:59', 'Late-night snack'], [15, '00:00', 'Late-night snack'],
  [15, '00:30', 'Late-night snack'], [15, '05:59', 'Late-night snack'], [15, '06:00', 'Breakfast'],
]) {
  test(`Dec ${day} at ${time} is ${expected}`, () => {
    assert.equal(mealName(`2026-12-${day}T${time}:00Z`, 'UTC'), expected);
  });
}

test('missing or invalid times use Date', () => {
  for (const value of [undefined, null, '', '2026-12-14', 'not a time', NaN, Infinity, new Date(NaN), false, {}]) {
    assert.equal(mealName(value, 'UTC'), 'Date');
  }
  assert.equal(mealName('2026-12-14T19:00:00Z', 'Invalid/Zone'), 'Date');
});

test('the same instant follows the displayed zone, including across midnight', () => {
  const instant = Date.parse('2026-12-15T02:30:00Z');
  assert.equal(mealName(instant, 'America/Los_Angeles'), 'Dinner');
  assert.equal(mealName(instant, 'America/Toronto'), 'Late-night snack');
  assert.equal(mealName(instant, 'Asia/Tokyo'), 'Lunch');
  assert.equal(mealName(new Date(2026, 11, 14, 9, 30)), 'Brunch');
});

test('stock plan titles follow schedule changes and custom titles keep their wording', () => {
  const meal = {restaurant: 'Cedar', restaurants: ['Birch'], selectedTime: '2026-12-14T12:30:00Z'};
  for (const prefix of ['Dinner', 'Date']) {
    assert.equal(planTitle({...meal, title: prefix}, 'UTC'), 'Lunch');
    assert.equal(planTitle({...meal, title: prefix + ' with friends'}, 'UTC'), 'Lunch with friends');
    assert.equal(planTitle({...meal, title: prefix + ' at Cedar'}, 'UTC'), 'Lunch at Cedar');
    assert.equal(planTitle({...meal, title: prefix + ' at Birch'}, 'UTC'), 'Lunch at Birch');
  }
  assert.equal(planTitle({...meal, title: 'Dinner at the museum'}, 'UTC'), 'Dinner at the museum');
  assert.equal(planTitle({...meal, selectedTime: '', title: 'Dinner with friends'}, 'UTC'), 'Date with friends');
});
