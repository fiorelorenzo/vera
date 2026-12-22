// What the code service does between two requests: queue again what a lost runner held, deliver what passed its handoff, send what the tracker is owed, and archive near a
// plan's cap. `server.mjs` runs it on a timer.
import { join } from "node:path";
import { archiveClosed } from "./archive.mjs";
import { RUNNER_OFFLINE_MS, createBoard } from "./board.mjs";
import { createDelivery } from "./delivery.mjs";
import { createHandoffGate } from "./handoff.mjs";
import { createOutbox } from "./outbox.mjs";
import { createStore } from "./store.mjs";

const ARCHIVE_EVERY_MS = 3600_000;
const TOKEN_CHECK_EVERY_MS = 2 * 60_000;

/**
 * @param {{ stateDir: string, installations: { id: string, credential?: string, archiveDone?: { at: number, downTo: number } }[], trackers: Map<string, object>, projects?: object[], github?: (project: object) => object, questions?: object, strings?: object, artifactExists?: (id: string) => Promise<boolean>, now?: () => number, log?: (event: object) => void }} args
 *   `trackers` holds one adapter per installation id (`tracker.mjs`); `github`, `questions` (the gate store) and `strings` are what delivery needs.
 */
export function createCodeService({ stateDir, installations, trackers, projects = [], github, questions, strings, artifactExists, now = Date.now, log = () => {} }) {
  const store = createStore(join(stateDir, "board.json"));
  const tracker = (id) => trackers.get(id);
  const board = createBoard({ store, tracker, now, log });
  const outbox = createOutbox({ store, tracker, now, log });
  const delivery = createDelivery({ store, board, projects, github, gate: createHandoffGate({ github, artifactExists }), questions, strings, now, log });
  let archiveAt = 0;
  let checkAt = 0;
  /** What the last check of each installation's token said. */
  const checked = new Map();
  async function checkTrackers() {
    for (const { id } of installations) {
      try {
        await tracker(id).check();
        checked.delete(id);
      } catch (error) {
        // A spent budget passes on its own.
        if (error.kind === "rate-limited") checked.delete(id);
        else checked.set(id, { problem: error.kind === "auth" ? "auth" : "unreachable", error: error.message });
      }
    }
  }

  return {
    store,
    board,
    handoff: delivery.handoff,
    /** What the head's model route asks about a run's token: who the run is for, on which machine, and how its project pays. */
    runs: {
      of(token) {
        const run = board.runOf(token);
        if (!run) return null;
        const { machine, person, project } = run;
        return { machine, person, project, pays: projects.find((p) => p.id === project)?.pays ?? null };
      },
      limit: (token, resetAt) => board.park(token, resetAt),
    },
    /** What `doctor` and the installation's own check read: whether each tracker answers its token, and each runner its heartbeat. */
    status() {
      const at = now();
      return {
        trackers: installations.map(({ id, credential }) => {
          const owed = store.state.trackers[id];
          const problem = checked.get(id) ?? (owed?.problem === "auth" ? owed : null);
          return { id, credential, ok: !problem, ...(problem ? { problem: problem.problem, error: problem.error } : {}) };
        }),
        runners: Object.entries(store.state.runners).map(([id, seenAt]) => ({ id, seenAt: new Date(seenAt).toISOString(), online: at - seenAt < RUNNER_OFFLINE_MS })),
      };
    },
    async tick() {
      board.expire();
      await delivery.advance();
      if (now() >= checkAt) {
        checkAt = now() + TOKEN_CHECK_EVERY_MS;
        await checkTrackers();
      }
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
