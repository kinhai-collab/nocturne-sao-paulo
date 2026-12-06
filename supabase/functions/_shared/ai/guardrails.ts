import { placeKey, publishedSummary } from './context.ts';
import type { State } from './flags.ts';
import type { Source } from './context.ts';
import type { Card, RankedOption, Reason } from './ranking.ts';
import { format, instructions } from './prompts/recommend_explain.v1.ts';

export interface ModelOption {
  name: string;
  source: Source;
  facts: Reason[];
  placeId?: string;
}
export interface ModelInput {
  options: ModelOption[];
  location?: string;
  matcherSummary?: string;
}
export interface Rewrite {
  name: string;
  why: string;
  tradeoffs: string;
  citations: string[];
}
type Generation = {skill: 'ai-recommend'; count: number} | {skill: 'ai-bio-draft'};
export type Gates = Generation & {
  capability: boolean;
  explanations: boolean;
  consent: boolean;
  configured: boolean;
};
export interface Guards {
  pre: ((g: Gates) => string | null)[];
  post: ((row: Rewrite, option: ModelOption) => boolean)[];
}

export function preflight(guards: Guards, state: State, configured: boolean, generation: Generation) {
  const gate: Gates = {
    ...generation,
    capability: state.flags.ai_recommend && (generation.skill !== 'ai-bio-draft' ||
      state.flags.ai_signals && state.learningEnabled),
    explanations: state.flags.ai_explanations,
    consent: state.consent === 'granted',
    configured,
  };
  for (const check of guards.pre) {
    const reason = check(gate);
    if (reason) return reason;
  }
  return null;
}

// Only these fields leave the process. A place label can itself contain pasted
// credentials, contact details or a schedule. In that case keep the local cards.
const sensitive =
  /[@\r\n\p{Cc}\p{Cf}]|https?:|www\.|\b(?:bearer|password|secret|access[_ -]?token|refresh[_ -]?token|api[_ -]?key)\b|(?:[\w-]{8,}\.){2}[\w-]{8,}|[\w-]{32,}|(?:\d[ ()+.-]*){7}|\b(?:[01]?\d|2[0-3]):[0-5]\d|\b(?:[1-9]|1[0-2])\s*(?:am|pm)\b|\b\d{4}[-/]\d{1,2}[-/]\d{1,2}|\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/iu;
const dateOrTime =
  /\b(?:mon|tue|wed|thu|fri|sat|sun|am|pm)\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+\d{1,2}\b|\b\d{1,2}[-/]\d{1,2}\b/i;
const safeLabel = (v: string) =>
  !!v && v.length <= 120 && !sensitive.test(v) && !dateOrTime.test(v) &&
  /^[\p{L}\p{M}\p{N} '&’.(),!\-·]+$/u.test(v) && !/[\w-]{20,}/.test(v);

// The bound includes the complete static instructions, schema and message
// framing. A byte-level tokenizer needs at most one token per UTF-8 byte.
const bytes = (s: string) => new TextEncoder().encode(s).length;
const fixedBytes = bytes(instructions) + bytes(JSON.stringify(format)) + 64;
export const inputLimit = 1200;
export function inputBound(input: ModelInput) {
  return fixedBytes + bytes(JSON.stringify(input));
}
export function buildModelInput(
  ranked: RankedOption[],
  location?: string,
  summary?: string,
): ModelInput | null {
  if (
    ranked.some((o) => !safeLabel(o.card.name)) ||
    new Set(ranked.map((o) => placeKey(o.card.name))).size !== ranked.length
  ) return null;
  const options = ranked.map(({ card, facts }) => ({
    name: card.name,
    source: card.source,
    facts: facts.map((f) => ({ id: f.id, text: f.text })),
  }));
  const matcherSummary = publishedSummary(summary);
  const input: ModelInput = {
    options,
    ...(typeof location === 'string' && safeLabel(location) ? { location } : {}),
    ...(matcherSummary ? { matcherSummary } : {}),
  };
  // Place identifiers do not help write a reason. Prefer useful evidence,
  // and trim optional context until even adversarial Unicode fits the limit.
  if (inputBound(input) <= inputLimit) return input;
  delete input.location;
  while (inputBound(input) > inputLimit) {
    const longest = [...options].sort((a, b) => b.facts.length - a.facts.length)[0];
    if (!longest || longest.facts.length < 2) break;
    longest.facts.pop();
  }
  return inputBound(input) <= inputLimit ? input : null;
}

const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const fields = (v: Record<string, unknown>, names: string[]) =>
  Object.keys(v).length === names.length && names.every((n) => Object.hasOwn(v, n));
function stripFactIds(value: unknown) {
  if (typeof value !== 'string') return value;
  const parts = value.split(/\[\s*f[1-9]\d*\.[1-9]\d*\s*\]/);
  if (parts.length === 1) return value;
  // Tidy only the joins left by markers. Preserve other spacing for validation.
  const cleaned = parts.reduce((left, right) => {
    const before = left.trimEnd(), after = right.trimStart();
    if (before.endsWith('.') && after.startsWith('.')) return before + after.slice(1);
    const space = before && after && !/^[.,;!?]/.test(after) ? ' ' : '';
    return before + space + after;
  });
  // A marker followed only by clause separators supplies no explanation.
  return /^[\s.;·]*$/.test(cleaned) ? '' : cleaned;
}
function validRewrite(v: unknown): v is Rewrite {
  return object(v) && fields(v, ['name', 'why', 'tradeoffs', 'citations']) && typeof v.name === 'string' &&
    typeof v.why === 'string' && !!v.why.trim() && v.why.length <= 160 &&
    typeof v.tradeoffs === 'string' && v.tradeoffs.length <= 120 && Array.isArray(v.citations) &&
    v.citations.length > 0 && v.citations.every((id) => typeof id === 'string') &&
    new Set(v.citations).size === v.citations.length;
}
// Accept reordered or combined factual clauses and short paraphrases. A
// closed vocabulary per grounded assertion also catches invented lowercase
// restaurant names, claims and instructions without relying on a name detector.
const alternatives: Record<string, string[]> = {
  'One of your restaurant choices': ['You selected this restaurant in the poll'],
  'Supported in the restaurant poll': ['Received interest in the restaurant poll', 'Has support in the poll'],
  'Suggested by a guest': ['A guest suggested it', 'A guest suggested this place'],
  'On your saved places list': ['You saved this place', 'One of your saved places'],
  'You showed interest in this place before': ['You previously showed interest here'],
  'Still learning your taste': [
    'A dinner option while we’re still learning your taste',
    'Still learning your preferences',
  ],
  'Included in the dinner options': ['One of the dinner options', 'An option for this dinner'],
  'You dismissed this place before': ['You previously dismissed this place'],
};
const normalized = (s: string) => s.toLowerCase().replaceAll('’', "'").trim();
function grounded(row: Rewrite, option: ModelOption) {
  const facts = option.facts.filter((f) => row.citations.includes(f.id));
  if (facts.length !== row.citations.length) return false;
  const clauses = (row.why + (row.tradeoffs ? ' · ' + row.tradeoffs : '')).split(
    /\s*(?:[·;.]|,?\s+(?:and|but)\s+)\s*/i,
  )
    .map(normalized).filter(Boolean);
  const used = new Set<string>();
  for (const clause of clauses) {
    const fact = facts.find((f) =>
      [f.text, ...(alternatives[f.text] || [])].some((s) => normalized(s) === clause)
    );
    if (!fact) return false;
    used.add(fact.id);
  }
  return used.size === facts.length;
}
export function createGuards(): Guards {
  return {
    pre: [
      (g) => g.capability && g.explanations ? null : 'flag_off',
      (g) => g.skill === 'ai-recommend' && g.count < 2 ? 'too_few_options' : null,
      (g) => g.consent ? null : 'consent',
      (g) => g.configured ? null : 'configuration',
    ],
    post: [grounded],
  };
}

export function applyRewrites(
  payload: unknown,
  input: ModelInput,
  templates: Card[],
  guards: Guards,
): Card[] {
  if (!object(payload) || !fields(payload, ['options']) || !Array.isArray(payload.options)) return templates;
  const rows = payload.options;
  if (rows.length !== templates.length || rows.some((r, i) => !object(r) || r.name !== templates[i].name)) {
    return templates;
  }
  return templates.map((card, i) => {
    const raw = rows[i];
    const row = { ...raw, why: stripFactIds(raw.why), tradeoffs: stripFactIds(raw.tradeoffs) };
    if (!validRewrite(row) || !guards.post.every((check) => check(row, input.options[i]))) return card;
    return {
      ...card,
      why: row.why,
      tradeoffs: row.tradeoffs,
      citations: [...row.citations],
      aiWritten: true,
    };
  });
}
