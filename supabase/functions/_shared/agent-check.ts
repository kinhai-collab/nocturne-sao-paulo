import { timePreferences } from './time-preferences.ts';
import { schedulingBusyCheck } from './calendar.ts';
import { CandidatePlan, minimumGroupGate, optionsVersion, runMatcher, ServerDelegate } from './scheduling.ts';

// Called only after the edge's existing identity verification and canonical mapping.
// begin/save also enforce organizer authority; no provider/storage errors cross this boundary.
export async function agentCheck(db: any, actor: string, meal: string, request: { scope?: string; skip?: string } = {}, dependencies = { matcher: runMatcher, busyCheck: schedulingBusyCheck }) {
  try {
    const { data: inputs, error } = await db.rpc('meal_agent_begin', { meal, actor, read_only: true });
    if (error) return { error: 'unavailable' };
    if (inputs?.error) return { error: ['unavailable', 'agent_limit'].includes(inputs.error) ? inputs.error : 'unavailable' };
    if (inputs?.status === 'waiting') return { agentResult: { status: 'waiting' } };
    if (minimumGroupGate(inputs.owner, inputs.participants.map((p: any) => p.memberRef)) === 'waiting') return { agentResult: { status: 'waiting' } };
    if (typeof inputs.timeZone !== 'string' || !inputs.timeZone || inputs.timeZone.length > 100 || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(inputs.timeZone)) return { error: 'invalid_options' };
    try { new Intl.DateTimeFormat('en', { timeZone: inputs.timeZone }); }
    catch { return { error: 'invalid_options' }; }
    if (!Array.isArray(inputs.times) || !Number.isFinite(inputs.duration) || inputs.duration <= 0 ||
      inputs.times.some((t: unknown) => typeof t !== 'string' || !Number.isFinite(Date.parse(t)) || new Date(t).toISOString() !== t)) return { error: 'invalid_options' };
    const allCandidates: CandidatePlan[] = inputs.times.map((start: string) => ({ start, durationMinutes: inputs.duration, timeZone: inputs.timeZone }));
    const now = inputs.checkedAt || new Date().toISOString();
    const constraints = inputs.constraints || [];
    const times = timePreferences.filterOptions(inputs.times, inputs.timeZone, constraints, request.scope, request.skip, now);
    if (!times.length) return { agentResult: { status: 'no_match', ...(request.scope ? { scope: request.scope } : {}) } };
    const candidates = allCandidates.filter(c => times.includes(c.start));
    // Hash the full ordered proposal list, so history and approval use the
    // existing options version, not the filtered subset.
    const hash = await optionsVersion(allCandidates);
    const { data: reservation, error: countError } = await db.rpc('meal_agent_count', {
      meal, actor, rev: inputs.input_rev, options_hash: hash,
      request: { text: inputs.preferenceText || '', scope: request.scope || '', ...(request.skip ? { skip: request.skip } : {}) },
    });
    if (countError) return { error: 'unavailable' };
    if (reservation?.error) return { error: ['stale','agent_limit'].includes(reservation.error) ? reservation.error : 'unavailable' };
    const delegates = await Promise.all(inputs.participants.map(async (p: any) =>
      new ServerDelegate(p.memberRef, p.times, await dependencies.busyCheck(db, p.memberRef, meal))));
    const result = await dependencies.matcher(candidates, delegates, [inputs.owner]);
    const reasons = result.status === 'works' ? timePreferences.reasons(result.proposedTime, inputs.timeZone, constraints, request.scope, now) : [];
    const { data: saved, error: saveError } = await db.rpc('meal_agent_finish', {
      meal, actor, rev: inputs.input_rev, try_id: reservation.tryId,
      status: result.status, proposed_time: result.status === 'works' ? result.proposedTime : null, reasons, options_hash: hash,
    });
    if (saveError) return { error: 'unavailable' };
    if (saved?.error) return { error: ['forbidden', 'stale', 'invalid_result'].includes(saved.error) ? saved.error : 'unavailable' };
    // Explicit projection even when the service response gains internal fields later.
    const r = saved.agentResult;
    return { agentResult: { status: r.status, ...(r.status === 'works' ? { proposedTime: r.proposedTime } : {}), computedAt: r.computedAt, optionsVersion: r.optionsVersion } };
  } catch { return { error: 'unavailable' }; }
}
