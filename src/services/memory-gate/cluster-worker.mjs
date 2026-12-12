// LOR-889: `planClusters` off the memory gate's event loop. Grouping an archive of 20,000 facts takes a few seconds of CPU, and the gate's
// process also forwards every agent's memory calls, so it runs in a worker thread (`planClustersOffThread` in `consolidate.mjs`).
import { parentPort, workerData } from "node:worker_threads";
import { planClusters } from "./consolidate.mjs";

parentPort.postMessage(planClusters(workerData.facts, { limits: workerData.limits }));
