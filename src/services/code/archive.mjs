// A tracker's plan caps how many cards it holds unarchived. Near the cap the oldest finished ones are archived, through the outbox like every
// other write (`code.installations[].archiveDone`).
import { add } from "./outbox.mjs";

/** @param {{ store: ReturnType<typeof import("./store.mjs").createStore>, installation: string, tracker: { unarchived: () => Promise<{ total: number, closed: { id: string, closedAt: string }[] }> }, at: number, downTo: number, now?: () => number }} args */
export async function archiveClosed({ store, installation, tracker, at, downTo, now = Date.now }) {
  const { total, closed } = await tracker.unarchived();
  if (total < at) return 0;
  const oldest = closed.sort((a, b) => a.closedAt.localeCompare(b.closedAt)).slice(0, total - downTo);
  if (oldest.length) store.update((state) => oldest.forEach(({ id }) => add(state, { key: `archive/${installation}/${id}`, installation, card: id, kind: "archive" }, now())));
  return oldest.length;
}
