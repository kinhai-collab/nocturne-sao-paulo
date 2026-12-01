// Only these general diet types may cross the restaurant-search boundary.
export const DIET_TERMS = ['vegetarian','vegan','pescatarian','halal','kosher','gluten-free','dairy-free'];
export const DIET_TAGS = [...DIET_TERMS,'nut-allergy','shellfish-allergy'];
export function validDietTerms(value: unknown): value is string[] {
  return Array.isArray(value) && value.length<=DIET_TERMS.length && new Set(value).size===value.length &&
    value.every(term=>typeof term==='string' && DIET_TERMS.includes(term));
}
export function placesTextQuery(city: string, food: string, dietTerms: unknown = []) {
  if(!validDietTerms(dietTerms))throw Error('unavailable');
  return `${food.trim() || 'Restaurants'} in ${city.trim()}${dietTerms.length?' '+dietTerms.join(' '):''}`;
}
