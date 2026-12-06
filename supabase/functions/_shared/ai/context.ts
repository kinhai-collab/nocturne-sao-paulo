export type Source = 'dinner' | 'suggestion' | 'list';
export type FactKind = Source | 'votes' | 'own_vote' | 'positive' | 'dismissed' | 'matcher_summary';
export interface Fact {
  kind: FactKind;
  name: string;
  placeId?: string;
  count?: number;
}

// This is the read-only, requester-scoped SQL projection. Provider implementations
// receive it only after membership was checked. Never accept one from the client.
export interface Projection {
  location?: string;
  dinner?: Place[];
  suggestions?: Place[];
  lists?: Place[];
  votes?: { name: string; count: number }[];
  ownVotes?: string[];
  signals?: (Place & { kind: string })[];
  matcherSummary?: string;
}
export interface Place {
  name: string;
  placeId?: string;
}
export interface ContextProvider {
  kind: string;
  fetch(actor: string, input: Projection): Fact[] | Promise<Fact[]>;
}
export interface SourcedFact extends Fact {
  source: string;
}
export class ContextProviders {
  private providers = new Map<string, ContextProvider>();
  register(provider: ContextProvider) {
    this.providers.set(provider.kind, provider);
    return this;
  }
  async collect(actor: string, input: Projection): Promise<SourcedFact[]> {
    const batches = await Promise.all(Array.from(this.providers.values(), async (provider) => {
      const facts = await provider.fetch(actor, input);
      return facts.map((fact) => ({ ...fact, source: provider.kind }));
    }));
    return batches.flat();
  }
}

export const placeKey = (name: string) => name.normalize('NFC').trim().toLowerCase();
export const validPlaceId = (id: unknown): id is string =>
  typeof id === 'string' && /^[\w-]{1,255}$/.test(id);
function places(rows: Place[] | undefined, kind: FactKind): Fact[] {
  if (!Array.isArray(rows)) return [];
  return rows.filter((p) => typeof p?.name === 'string' && p.name.trim() && p.name.length <= 450)
    .map((p) => ({ kind, name: p.name.trim(), ...(validPlaceId(p.placeId) ? { placeId: p.placeId } : {}) }));
}

// The matcher provider accepts only the two published sentence formats.
// Dates, times and time zones from every other field stop at the projection.
export function publishedSummary(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  if (
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),? (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?:[1-9]|[12]\d|3[01]), (?:[1-9]|1[0-2]):[0-5]\d (?:AM|PM) works for the group\.?$/
      .test(value) ||
    value === 'None of the proposed times work for the group'
  ) return value;
}

export function createProviders() {
  return new ContextProviders()
    .register({
      kind: 'dinner',
      fetch: (_, input) => [
        ...places(input.dinner, 'dinner'),
        ...places(input.suggestions, 'suggestion'),
      ],
    })
    .register({ kind: 'lists', fetch: (_, input) => places(input.lists, 'list') })
    .register({
      kind: 'votes',
      fetch: (_, input) => [
        ...(input.votes || []).flatMap((v) =>
          typeof v?.name === 'string' && Number.isSafeInteger(v.count) && v.count > 0
            ? [{ kind: 'votes' as const, name: v.name, count: v.count }]
            : []
        ),
        ...(input.ownVotes || []).flatMap((name) =>
          typeof name === 'string' && name.trim() ? [{kind: 'own_vote' as const, name}] : []
        ),
      ],
    })
    .register({
      kind: 'history',
      fetch: (_, input) =>
        (input.signals || []).flatMap((signal) => {
          if (signal.kind === 'dismissed') return places([signal], 'dismissed');
          if (['vote', 'suggest', 'list-save', 'guide-heart', 'chosen'].includes(signal.kind)) {
            return places([signal], 'positive');
          }
          return [];
        }),
    })
    .register({
      kind: 'matcher_summary',
      fetch: (_, input) => {
        const summary = publishedSummary(input.matcherSummary);
        return summary ? [{ kind: 'matcher_summary', name: summary }] : [];
      },
    });
}
