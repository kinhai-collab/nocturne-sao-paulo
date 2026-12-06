import assert from 'node:assert/strict';
import {rpcNames} from './harness.mjs';

const root = new URL('../../', import.meta.url);
const aiRoot = new URL('supabase/functions/_shared/ai/', root);
async function* files(dir: URL): AsyncGenerator<URL> {
  for await (const entry of Deno.readDir(dir)) {
    if (['.git','node_modules'].includes(entry.name) || entry.isSymlink) continue;
    const url = new URL(encodeURIComponent(entry.name) + (entry.isDirectory ? '/' : ''), dir);
    if (entry.isDirectory) yield* files(url);
    if (entry.isFile) yield url;
  }
}

Deno.test('Calendar firewall — AI modules cannot import calendar code or query calendar tables', async () => {
  for await (const file of files(aiRoot)) {
    const source = await Deno.readTextFile(file);
    assert.doesNotMatch(source, /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)['"][^'"]*calendar[^'"]*['"]|\bmeal_calendar_/i, file.pathname);
    if (!file.pathname.endsWith('/openai.ts')) assert.doesNotMatch(source, /api\.openai\.com/, file.pathname);
  }
});

function checkDatabaseUse(source: string, label: string) {
  // This implementation uses RPCs exclusively. Disallow dynamic table paths and
  // require a literal allow-listed SQL function at each RPC invocation.
  assert.doesNotMatch(source, /(?:\.\s*|\[\s*['"])(?:insert|update|upsert|delete)(?:\s*\(|['"]\s*\]\s*\()/, label);
  assert.doesNotMatch(source, /\bdb\s*(?:\.\s*from\b|\[)/, label);
  for (const call of source.matchAll(/\.\s*rpc\s*\(\s*([^,)\n]+)/g)) {
    const literal = /^['"](\w+)['"]$/.exec(call[1].trim());
    assert(literal && rpcNames.has(literal[1]), label + ' calls ' + call[1]);
  }
}

Deno.test('No write paths — all AI sources and authenticated AI dispatch use only allow-listed database RPCs', async () => {
  for await (const file of files(aiRoot)) checkDatabaseUse(await Deno.readTextFile(file), file.pathname);
  const edge = await Deno.readTextFile(new URL('supabase/functions/meal-planner/index.ts', root));
  const dispatch = edge.split("input.action.startsWith('ai-')) {")[1]?.split("\n    if (")[0];
  assert(dispatch && dispatch.includes('aiAction(db, canonical, input,'));
  assert(edge.indexOf("input.action.startsWith('ai-')") > edge.indexOf('const canonical = await canonicalAccount(db,actor,microsoft)'));
  checkDatabaseUse(dispatch, 'meal-planner AI dispatch');
  // New AI actions must stay inside this authenticated route.
  assert.equal([...edge.matchAll(/input\.action\s*(?:===|==)\s*['"]ai-/g)].length, 0);
});

Deno.test('Repository sources contain no OpenAI key-like strings', async () => {
  const keyLike = new RegExp('\\b' + ['s','k'].join('') + '-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}');
  for await (const file of files(root)) {
    if (/\.(?:png|jpe?g|webp|heic|ico|pdf|woff2?|ttf|gif|zip|wasm)$/i.test(file.pathname)) continue;
    // Report the path only, including on failure.
    assert(!keyLike.test(await Deno.readTextFile(file)), file.pathname);
  }
});
