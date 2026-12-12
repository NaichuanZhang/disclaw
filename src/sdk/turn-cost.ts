/**
 * Per-turn cost from the SDK's cumulative `total_cost_usd`.
 *
 * `total_cost_usd` on a `result` message is cumulative over the CLI session —
 * and a *resumed* CLI child carries the cost of the transcript it resumed. So
 * the baseline has to survive a respawn (idle reap, restart): `session.ts`
 * persists the last cumulative value next to the session id and seeds the
 * baseline from it when it resumes. Without that, the first turn after every
 * respawn reported the whole session's cost again.
 *
 * If the cumulative value is *below* the baseline, the CLI's counter started
 * over (a fresh session the baseline was not cleared for), so the whole total
 * belongs to this turn — never report 0 for a turn that clearly cost something.
 *
 * Pure: kept out of `session.ts` so a test can import it without the db graph.
 */
export function computeTurnCost(total: number, baseline: number): number {
  const t = Number.isFinite(total) && total > 0 ? total : 0;
  const b = Number.isFinite(baseline) && baseline > 0 ? baseline : 0;
  if (t === 0) return 0;
  return t >= b ? t - b : t;
}
