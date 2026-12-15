(function (root) {
  'use strict';
  const clocks = new Map();

  function mealName(startTimeOrEpoch, zone) {
    const isInstant = typeof startTimeOrEpoch === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(startTimeOrEpoch);
    if (!isInstant && typeof startTimeOrEpoch !== 'number' && !(startTimeOrEpoch instanceof Date)) return 'Date';
    const start = new Date(startTimeOrEpoch);
    if (!Number.isFinite(start.getTime())) return 'Date';
    // Use the card's clock zone for stored plans. Without a zone, use the viewer's local clock.
    try {
      if (!clocks.has(zone)) {
        clocks.set(zone, new Intl.DateTimeFormat('en-GB', {timeZone: zone, hour: '2-digit', hourCycle: 'h23'}));
      }
      const hour = Number(clocks.get(zone).format(start));
      if (hour < 6 || hour >= 21) return 'Late-night snack';
      if (hour < 9) return 'Breakfast';
      if (hour < 11) return 'Brunch';
      if (hour < 15) return 'Lunch';
      if (hour < 18) return 'Early supper';
      return 'Dinner';
    } catch {
      return 'Date';
    }
  }

  function planTitle(meal, zone) {
    const name = mealName(meal.selectedTime, zone);
    const title = meal.title;
    if (!title || title === 'Dinner' || title === 'Date') return name;
    if (title === 'Dinner with friends' || title === 'Date with friends') return name + ' with friends';
    // Match only the wizard's exact venue defaults (including its input length limit).
    for (const venue of [meal.restaurant, ...(meal.restaurants || [])]) {
      if (venue && (title === ('Dinner at ' + venue).slice(0, 100) || title === ('Date at ' + venue).slice(0, 100))) {
        return name + ' at ' + venue;
      }
    }
    return title;
  }

  const api = Object.freeze({mealName, planTitle});
  root.EnkaiMealName = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window === 'undefined' ? globalThis : window);
