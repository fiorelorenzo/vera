// `planConflictPairs` off the memory gate's event loop (`planConflictPairsOffThread` in `conflicts.mjs`), as `cluster-worker.mjs` does for the merge step.
import { parentPort, workerData } from "node:worker_threads";
import { planConflictPairs } from "./conflicts.mjs";

parentPort.postMessage(planConflictPairs(workerData.facts, { judged: new Set(workerData.judged), limit: workerData.limit ?? Infinity, limits: workerData.limits }));
