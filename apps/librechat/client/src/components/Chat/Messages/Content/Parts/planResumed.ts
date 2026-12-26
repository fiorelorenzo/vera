/**
 * TENANT-ONLY. Never goes upstream: see docs/servers/planning.md in the Vera repo.
 *
 * The turn the head starts by itself when a plan's questions were answered arrives as a user message whose text the model
 * reads: one fixed English line, one JSON line, then what was found and answered. The chat draws it as a system line,
 * never as words the person wrote. Header and payload must both match, so a person who quotes the line still sees theirs.
 */

/** Mirrors `PLAN_HEADER` of `src/services/planning/plan.mjs` and `tenantPlanTurn.js`: change all three together. */
const PLAN_HEADER =
  'Your plan goes on: the person answered. Carry on from what is below, without asking again what is answered.\n';

export interface PlanResumed {
  title: string;
}

export function parsePlanResumed(text?: string | null): PlanResumed | null {
  if (!text || !text.startsWith(PLAN_HEADER)) {
    return null;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text.slice(PLAN_HEADER.length).split('\n', 1)[0]);
  } catch {
    return null;
  }
  if (
    payload == null ||
    typeof payload !== 'object' ||
    !('kind' in payload) ||
    payload.kind !== 'plan_resumed' ||
    !('title' in payload) ||
    typeof payload.title !== 'string'
  ) {
    return null;
  }
  return { title: payload.title };
}
