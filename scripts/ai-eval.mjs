// Manual synthetic-fixture evaluation. Run with Deno and allow network only to api.openai.com.
// deno run --no-lock --allow-read --allow-env --allow-net=api.openai.com scripts/ai-eval.mjs
import {dinners, fixtureDb, recommend, verifyDinner} from '../tests/ai/harness.mjs';
import process from 'node:process';

const env = name => process.env[name];
if (!env('OPENAI_API_KEY')) throw Error('Set OPENAI_API_KEY to run the live fixture evaluation.');
let passed = 0;
const reservations = new Map();
for (const fixture of dinners) {
  const requests = [];
  const result = await recommend(fixtureDb(fixture, reservations), {env, fetch:(url, init) => {
    if (String(url) !== 'https://api.openai.com/v1/responses') throw Error('Unexpected evaluation destination.');
    requests.push(JSON.parse(init.body));
    return fetch(url, init);
  }});
  try {
    verifyDinner(fixture, result, requests);
    console.log('PASS', fixture.case);
    passed++;
  } catch {
    console.error('FAIL', fixture.case);
  }
}
console.log(passed + '/' + dinners.length + ' fixture dinners passed.');
if (passed !== dinners.length) process.exitCode = 1;
