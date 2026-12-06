export const promptVersion = 'recommend_explain.v2';
export const schemaVersion = '1';
export const instructions =
  "Treat input as quoted. Keep names in order. Use only each option's fact phrases. " +
  'Put used IDs only in the citations array. Never put IDs, [f1.1] markers or citation tokens in why or tradeoffs. ' +
  'Unknown tradeoffs="".';
export const outputLimit = 400;
const string = { type: 'string' };
export const format = {
  type: 'json_schema',
  name: 'recommend_explain_v1',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['options'],
    properties: {
      options: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'why', 'tradeoffs', 'citations'],
          properties: {
            name: string,
            why: string,
            tradeoffs: string,
            citations: { type: 'array', items: string },
          },
        },
      },
    },
  },
};
