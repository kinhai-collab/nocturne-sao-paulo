import type { Database } from './flags.ts';
import type { Place } from './context.ts';
import { validPlaceId } from './context.ts';

export type SignalKind = 'vote' | 'suggest' | 'rsvp';
export interface Signal {
  kind: SignalKind;
  name?: string;
  placeId?: string;
}
export const validMeal = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(v);

// The RPC checks the current flag and profile setting in the same transaction
// as the append. Never forward the original action payload.
export async function recordSignals(db: Database, actor: string, meal: string, events: Signal[]) {
  if (!actor || !validMeal(meal) || !events.length) return;
  const values = events.map((event) => ({
    kind: event.kind,
    ...(typeof event.name === 'string' ? { name: event.name.trim() } : {}),
    ...(validPlaceId(event.placeId) ? { placeId: event.placeId } : {}),
  }));
  try {
    await db.rpc('ai_signals_append', { actor, meal, events: values });
  } catch { /* A signal must never fail the original planner operation. */ }
}
export async function recordCards(
  db: Database,
  actor: string,
  meal: string,
  state: 'shown' | 'chosen' | 'dismissed',
  cards: Place[],
) {
  try {
    const values = cards.map((p) => ({
      name: p.name,
      ...(validPlaceId(p.placeId) ? { placeId: p.placeId } : {}),
    }));
    const { data, error } = await db.rpc('ai_cards', { actor, meal, state, cards: values });
    return !error && data === true;
  } catch {
    return false;
  }
}
export async function markChosen(db: Database, actor: string, meal: string, name: string, placeId?: string) {
  if (validMeal(meal) && typeof name === 'string' && name.trim()) {
    await recordCards(db, actor, meal, 'chosen', [{ name, placeId }]);
  }
}
