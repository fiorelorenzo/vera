// LOR-1075: the themes step off the memory gate's event loop. Mapping a large archive takes 10 to 20 seconds of CPU, and the gate's process also forwards
// every agent's memory calls, so the step runs in a worker thread (`mapThemesOffThread` in `themes.mjs`). The worker reads and writes the catalogue files
// itself; the memory model is the one thing it cannot hold, so each model call goes to the parent as a message and its answer comes back as one.
import { parentPort, workerData } from "node:worker_threads";
import { createThemeStore, mapThemes } from "./themes.mjs";

const { bank, memories, dir, limits, clockOffset } = workerData;
const pending = new Map();
let nextCall = 0;

parentPort.on("message", (message) => {
  const waiting = pending.get(message.call);
  if (!waiting) return;
  pending.delete(message.call);
  if (message.error === undefined) waiting.resolve(message.answer);
  else waiting.reject(new Error(message.error));
});

const callModel = (request) =>
  new Promise((resolve, reject) => {
    nextCall += 1;
    pending.set(nextCall, { resolve, reject });
    parentPort.postMessage({ kind: "model", call: nextCall, request });
  });

try {
  const done = await mapThemes({
    bank,
    memories,
    callModel,
    store: createThemeStore(dir),
    limits,
    now: () => Date.now() + clockOffset,
    log: (entry) => parentPort.postMessage({ kind: "log", entry }),
  });
  parentPort.postMessage({ kind: "done", done });
} catch (err) {
  parentPort.postMessage({ kind: "failed", error: err?.message ?? String(err) });
} finally {
  // The listener above would keep the worker, and so the process, alive.
  parentPort.removeAllListeners("message");
  parentPort.close();
}
