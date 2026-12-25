// An in-memory tracker for the code service's tests, or one kept in a file when a test kills the process between two steps.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { TrackerError } from "./tracker.mjs";

export function fakeTracker({ file, cards = {} } = {}) {
  const data = file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { objects: {}, applied: [], duplicates: 0 };
  const save = () => {
    if (!file) return;
    writeFileSync(`${file}.tmp`, JSON.stringify(data));
    renameSync(`${file}.tmp`, file);
  };
  return {
    data,
    cards,
    /** Errors the next `write` calls throw, in order; one with `after: true` is thrown once the write has landed (a lost answer). */
    fail: [],
    async write(entry) {
      const failure = this.fail.shift();
      if (failure && !failure.after) throw failure.error;
      if (entry.kind === "comment" || entry.kind === "activity") {
        // Linear refuses a second object under one id.
        if (data.objects[entry.id]) {
          data.duplicates += 1;
          save();
          throw new TrackerError("permanent", "id already exists");
        }
        data.objects[entry.id] = true;
      }
      data.applied.push(entry);
      save();
      if (failure) throw failure.error;
    },
    check: async () => {},
    exists: async (entry) => Boolean(data.objects[entry.id]),
    // No priority unless a test gives the card one: what a tracker does not say stays as it was delegated.
    readCard: async (id) => ({ delegated: true, closed: false, canceled: false, createdAt: "2026-01-01T00:00:00Z", ...cards[id] }),
    describeCard: async (id) => ({ id, title: "A card", description: "", state: "Todo", comments: [] }),
    unarchived: async () => ({ total: 0, closed: [] }),
  };
}
