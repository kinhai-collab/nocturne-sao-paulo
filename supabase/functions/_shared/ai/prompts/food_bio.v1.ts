export const promptVersion = 'food_bio.v1';
export const schemaVersion = '1';
export const openings = [
  'I enjoy', 'I have a soft spot for', "I'm always up for", 'My go-to picks include', 'I like exploring',
];
export const instructions =
  'Draft one first-person food bio under 280 characters. Start with exactly one of these openings: ' +
  openings.join(' | ') + '. Finish with one to three of the supplied foods, copied exactly. ' +
  'Join two foods with " and ", or three with a comma and a final ", and ". End with a period. Add nothing else.';
export const outputLimit = 120;
export const format = {
  type: 'json_schema', name: 'food_bio_v1', strict: true,
  schema: {
    type: 'object', additionalProperties: false, required: ['bio'],
    properties: {bio: {type: 'string'}},
  },
};
