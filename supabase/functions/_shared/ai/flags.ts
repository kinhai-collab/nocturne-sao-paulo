export interface Database {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: any; error?: unknown }>;
}
export const flagNames = ['ai_signals', 'ai_recommend', 'ai_group_summary', 'ai_explanations'] as const;
export type Flag = typeof flagNames[number];
export interface State {
  flags: Record<Flag, boolean>;
  consent: 'granted' | 'declined' | null;
  learningEnabled: boolean;
}
export async function readState(db: Database, actor: string): Promise<State | null> {
  if (!actor) return null;
  try {
    const { data, error } = await db.rpc('ai_state', { actor });
    if (error || !data?.flags) return null;
    const flags = Object.fromEntries(
      flagNames.map((name) => [name, data.flags[name] === true]),
    ) as State['flags'];
    return {
      flags,
      consent: ['granted', 'declined'].includes(data.consent) ? data.consent : null,
      learningEnabled: data.learningEnabled === true,
    };
  } catch {
    return null;
  }
}
export async function aiDiscovery(db: Database, actor: string) {
  const state = await readState(db, actor);
  if (!state || !Object.values(state.flags).some(Boolean)) return null;
  return { flags: state.flags, consent: state.consent };
}
