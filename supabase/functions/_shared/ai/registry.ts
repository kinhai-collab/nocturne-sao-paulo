import type { Database, Flag, State } from './flags.ts';
import type { RankedOption } from './ranking.ts';
import { summarize } from './ranking.ts';
import { explain } from './explain.ts';
import type { Dependencies } from './explain.ts';
import type { Guards } from './guardrails.ts';
import { recordCards } from './signals.ts';

export interface SkillContext {
  db: Database;
  actor: string;
  meal: string;
  state: State;
  ranked: RankedOption[];
  location?: string;
  matcherSummary?: string;
  guards: Guards;
  deps: Dependencies;
}
export interface Skill {
  name: string;
  schemaVersion: string;
  flag: Flag;
  kind: 'recommend' | 'action';
  run(context: SkillContext): Promise<Record<string, unknown>> | Record<string, unknown>;
}
export class SkillRegistry {
  private entries = new Map<string, Skill>();
  register(skill: Skill) {
    if (skill.kind !== 'recommend') throw new Error('Only recommendation skills are enabled');
    this.entries.set(skill.name, skill);
    return this;
  }
  get(name: string) {
    return this.entries.get(name);
  }
}
export function createSkills() {
  return new SkillRegistry().register({
    name: 'ai-recommend',
    schemaVersion: '1',
    flag: 'ai_recommend',
    kind: 'recommend',
    async run(c) {
      const top = c.ranked.slice(0, 5);
      const result = await explain(c, top);
      if (result.options.length) await recordCards(c.db, c.actor, c.meal, 'shown', result.options);
      return result;
    },
  }).register({
    name: 'ai-group-summary',
    schemaVersion: '1',
    flag: 'ai_group_summary',
    kind: 'recommend',
    async run(c) {
      const started = Date.now();
      const result = { ...summarize(c.ranked), mode: 'rules' };
      try {
        await c.db.rpc('ai_log', {
          actor: c.actor,
          meal: c.meal,
          metadata: {
            skill: 'ai-group-summary',
            schemaVersion: '1',
            promptVersion: null,
            model: null,
            tokensIn: 0,
            tokensOut: 0,
            latencyMs: Date.now() - started,
            status: 'fallback',
            fallbackReason: 'deterministic_summary',
            cacheHit: false,
          },
        });
      } catch { /* Summary delivery is independent of analytics. */ }
      return result;
    },
  });
}
