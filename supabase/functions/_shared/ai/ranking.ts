import { placeKey } from './context.ts';
import type { Fact, Place, Source } from './context.ts';

export interface Reason {
  id: string;
  text: string;
}
export interface Card extends Place {
  source: Source;
  why: string;
  tradeoffs: string;
  confidence: 'high' | 'medium' | 'low';
  citations: string[];
  aiWritten: boolean;
}
export interface RankedOption {
  card: Card;
  facts: Reason[];
  votes: number;
}
interface Candidate extends Place {
  source: Source;
  inDinner: boolean;
  suggested: boolean;
  saved: boolean;
  ownVote: boolean;
  positives: number;
  dismissed: boolean;
  votes: number;
  ordinal: number;
}

export function rank(facts: Fact[]): RankedOption[] {
  const byId = new Map<string, Candidate>();
  const byName = new Map<string, Candidate[]>();
  const candidates: Candidate[] = [];
  function find(fact: Fact) {
    const names = byName.get(placeKey(fact.name)) || [];
    if (fact.placeId) return byId.get(fact.placeId) || names.find((p) => !p.placeId);
    // Name-only votes belong to the dinner's named poll option.
    return names.find((p) => p.inDinner) || names[0];
  }
  for (const f of facts) {
    if (f.kind !== 'dinner' && f.kind !== 'suggestion' && f.kind !== 'list') continue;
    let p = find(f);
    if (!p) {
      p = {
        name: f.name,
        source: f.kind,
        inDinner: false,
        suggested: false,
        saved: false,
        ownVote: false,
        positives: 0,
        dismissed: false,
        votes: 0,
        ordinal: candidates.length,
      };
      candidates.push(p);
      const key = placeKey(f.name);
      byName.set(key, [...(byName.get(key) || []), p]);
    }
    if (f.placeId) {
      p.placeId = f.placeId;
      byId.set(f.placeId, p);
    }
    if (f.kind === 'suggestion') {
      p.suggested = true;
      p.source = 'suggestion';
    }
    if (f.kind === 'list') p.saved = true;
    if (f.kind === 'dinner') p.inDinner = true;
  }
  for (const f of facts) {
    if (!['votes', 'own_vote', 'positive', 'dismissed'].includes(f.kind)) continue;
    const p = find(f);
    if (!p) continue;
    if (f.kind === 'votes') p.votes = f.count || 0;
    if (f.kind === 'own_vote' && p.inDinner) p.ownVote = true;
    if (f.kind === 'positive') p.positives++;
    if (f.kind === 'dismissed') p.dismissed = true;
  }
  const cold = !candidates.some((p) => p.votes || p.ownVote || p.saved || p.suggested || p.positives || p.dismissed);
  const score = (p: Candidate) =>
    p.votes * 3 + 2 * (Number(p.ownVote) + Number(p.suggested) + Number(p.saved)) + Math.min(3, p.positives);
  candidates.sort((a, b) =>
    cold ? a.ordinal - b.ordinal : Number(a.dismissed) - Number(b.dismissed) || score(b) - score(a) ||
      a.name.localeCompare(b.name, 'en') || a.ordinal - b.ordinal
  );
  return candidates.map((p, i) => {
    const reasons: string[] = [];
    if (p.ownVote) reasons.push('One of your restaurant choices');
    if (p.votes) reasons.push('Supported in the restaurant poll');
    if (p.suggested) reasons.push('Suggested by a guest');
    if (p.saved) reasons.push('On your saved places list');
    if (p.positives) reasons.push('You showed interest in this place before');
    if (!reasons.length) reasons.push(cold ? 'Still learning your taste' : 'Included in the dinner options');
    const why = reasons.slice(0, 2).join(' · ');
    if (p.dismissed) reasons.push('You dismissed this place before');
    const evidence = reasons.map((text, j) => ({ id: `f${i + 1}.${j + 1}`, text }));
    const card: Card = {
      name: p.name,
      ...(p.placeId ? { placeId: p.placeId } : {}),
      source: p.source,
      why,
      tradeoffs: p.dismissed ? 'You dismissed this place before' : '',
      confidence: p.dismissed ? 'low' : score(p) >= 5 ? 'high' : score(p) > 0 ? 'medium' : 'low',
      citations: evidence.filter((_, j) => j < 2 || p.dismissed && j === reasons.length - 1).map((f) => f.id),
      aiWritten: false,
    };
    return { card, facts: evidence, votes: p.votes };
  });
}

// Agreements describe collective evidence only. Personal list/history ranking
// must never be presented as the group's preference.
export function summarize(ranked: RankedOption[]) {
  const poll = ranked.filter((p) => p.votes > 0).sort((a, b) =>
    b.votes - a.votes || a.card.name.localeCompare(b.card.name, 'en')
  );
  const tied = poll.length > 1 && poll[0].votes === poll[1].votes;
  const agreements = !poll.length || tied ? [] : [`Most interest is in ${poll[0].card.name}.`];
  const openQuestions = !poll.length
    ? ['Which restaurant would the group prefer?']
    : poll.length > 1 && poll[0].votes - poll[1].votes <= 1
    ? ['The leading places are close.']
    : [];
  return { agreements, openQuestions };
}
