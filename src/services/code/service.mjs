// What the code service does between two requests: queue again what a lost runner held, deliver what passed its handoff, send what the tracker is owed, and archive near a
// plan's cap. `server.mjs` runs it on a timer.
import { join } from "node:path";
import { archiveClosed } from "./archive.mjs";
import { createBoard } from "./board.mjs";
import { createDelivery } from "./delivery.mjs";
import { createHandoffGate } from "./handoff.mjs";
import { createOutbox } from "./outbox.mjs";
import { createStore } from "./store.mjs";

const ARCHIVE_EVERY_MS = 3600_000;

/**
 * @param {{ stateDir: string, installations: { id: string, archiveDone?: { at: number, downTo: number } }[], trackers: Map<string, object>, projects?: object[], github?: (project: object) => object, questions?: object, strings?: object, artifactExists?: (id: string) => Promise<boolean>, now?: () => number, log?: (event: object) => void }} args
 *   `trackers` holds one adapter per installation id (`tracker.mjs`); `github`, `questions` (the gate store) and `strings` are what delivery needs.
 */
export function createCodeService({ stateDir, installations, trackers, projects = [], github, questions, strings, artifactExists, now = Date.now, log = () => {} }) {
  const store = createStore(join(stateDir, "board.json"));
  const tracker = (id) => trackers.get(id);
  const board = createBoard({ store, tracker, now, log });
  const outbox = createOutbox({ store, tracker, now, log });
  const delivery = createDelivery({ store, board, projects, github, gate: createHandoffGate({ github, artifactExists }), questions, strings, tracker, now, log });
  let archiveAt = 0;

  return {
    store,
    board,
    handoff: delivery.handoff,
    async tick() {
      board.expire();
      await delivery.advance();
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
