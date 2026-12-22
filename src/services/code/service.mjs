// What the code service does between two requests: queue again what a lost runner held, send what the tracker is owed, and archive near a
// plan's cap. `server.mjs` runs it on a timer.
import { join } from "node:path";
import { archiveClosed } from "./archive.mjs";
import { createBoard } from "./board.mjs";
import { createOutbox } from "./outbox.mjs";
import { createStore } from "./store.mjs";

const ARCHIVE_EVERY_MS = 3600_000;

/**
 * @param {{ stateDir: string, installations: { id: string, archiveDone?: { at: number, downTo: number } }[], trackers: Map<string, object>, now?: () => number, log?: (event: object) => void }} args
 *   `trackers` holds one adapter per installation id (`tracker.mjs`).
 */
export function createCodeService({ stateDir, installations, trackers, now = Date.now, log = () => {} }) {
  const store = createStore(join(stateDir, "board.json"));
  const tracker = (id) => trackers.get(id);
  const board = createBoard({ store, tracker, now, log });
  const outbox = createOutbox({ store, tracker, now, log });
  let archiveAt = 0;

  return {
    store,
    board,
    async tick() {
      board.expire();
      if (now() >= archiveAt) {
        archiveAt = now() + ARCHIVE_EVERY_MS;
        for (const { id, archiveDone } of installations) {
          if (!archiveDone) continue;
          try {
            await archiveClosed({ store, installation: id, tracker: tracker(id), ...archiveDone, now });
          } catch (error) {
            log({ level: "warn", msg: "archive pass failed", installation: id, error: error.message });
          }
        }
      }
      await outbox.flush();
    },
  };
}
