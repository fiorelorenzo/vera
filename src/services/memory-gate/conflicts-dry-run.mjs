#!/usr/bin/env node
// What the conflict step (`conflicts.mjs`) would do to one archive, without doing it. Lists the bank's facts (reads only), leaves out what the mechanical
// cleanup rules would invalidate, asks the memory model about up to `--calls` batches of pairs (8 pairs each) and PRINTS each pair: its class, whether the run
// would settle it (and which memory it would invalidate) or leave it open, both texts and dates. It writes no record, no judged file, and sends Hindsight
// nothing but GET: the client it is given refuses any other method.
//
//   node src/services/memory-gate/conflicts-dry-run.mjs --bank <id> [--calls N] [--json]
//
// It reads the same configuration as the memory gate (`server.mjs`): the tenant, the install's environment, the Hindsight key through the vault reader, the
// memory model the tenant chose. In the compose install run it inside the gate's container, as that container's `memory-gate` service would run (docs/servers/hindsight.md).
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bankClient, listAll, planFacts } from "./cleanup.mjs";
import { CONFLICT_CLASSES, CONFLICT_LIMITS, confirmedChecker, createConflictStore, findConflicts } from "./conflicts.mjs";

const PAGE = 5000;
const clip = (text, n = 160) => {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
};
const day = (value) => (value ? String(value).slice(0, 10) : "no date");

/** A bank client that only reads: any other method throws before a request is made. */
export const readOnly = (call) => async (method, path, options) => {
  if (method !== "GET") throw new Error(`dry run: refused ${method} ${path}`);
  return call(method, path, options);
};

/**
 * @param {object} args
 * @param {(method: string, path: string, options?: object) => Promise<any>} args.call - the bank's REST client (wrapped read-only here).
 * @param {(request: object) => Promise<object>} args.callModel
 * @param {ReturnType<typeof createConflictStore>} args.store - only read: the judged pairs and the confirmed memories.
 * @param {string} args.bank
 * @param {number} [args.calls] - at most this many model calls (default: a run's cap).
 */
export async function dryRunConflicts({ call, callModel, store, bank, calls = CONFLICT_LIMITS.callsPerRun, staleExperienceDays = 180, now = Date.now }) {
  const read = readOnly(call);
  const facts = [];
  for (const type of ["world", "experience"]) facts.push(...(await listAll(read, "/memories/list", { query: { type }, key: "items", page: PAGE })));
  const planned = new Set(planFacts(facts, { now: now(), staleExperienceDays }).map((item) => item.id));
  const isConfirmed = confirmedChecker(store, bank);
  const done = await findConflicts({ call: read, callModel, facts: facts.filter((f) => (f.state ?? "valid") === "valid" && !planned.has(f.id)), store, bank, isConfirmed, dryRun: true, now, limits: { ...CONFLICT_LIMITS, callsPerRun: calls } });
  const byClass = Object.fromEntries(CONFLICT_CLASSES.map((c) => [c, 0]));
  for (const p of done.proposals) byClass[p.class] += 1;
  const settled = done.proposals.filter((p) => p.wouldSettle).length;
  return {
    bank,
    firstRun: done.firstRun,
    settleCap: done.settleCap,
    proposals: done.proposals,
    failures: done.failures,
    summary: { listed: facts.length, pairsAsked: done.counts.conflictPairsJudged, modelCalls: done.counts.conflictModelCalls, pairsPending: done.counts.conflictPairsPending, contradicting: done.proposals.length, byClass, wouldSettle: settled, wouldStayOpen: done.proposals.length - settled },
  };
}

/** The report as text: one block per contradicting pair, then the summary. */
export function formatReport(report) {
  const lines = [];
  for (const p of report.proposals) {
    lines.push(`[${p.class}] ${p.wouldSettle ? `WOULD SETTLE: invalidate the older, ${p.a.id}` : p.eligible ? "stays open (over this run's cap, or a memory is confirmed)" : "stays open"}  (${p.source}, priority ${p.priority})`);
    lines.push(`  older ${p.a.id} (${day(p.a.date)}${p.a.tags.length ? `, ${p.a.tags.join(" ")}` : ""}): ${clip(p.a.text)}`);
    lines.push(`  newer ${p.b.id} (${day(p.b.date)}${p.b.tags.length ? `, ${p.b.tags.join(" ")}` : ""}): ${clip(p.b.text)}`);
    const g = p.signals ?? {};
    lines.push(`  signals: sameSubject=${g.sameSubject} bothCanHold=${g.bothCanHold} newerReplaces=${g.newerReplaces} clearFromText=${g.clearFromText}, overlap score ${p.score}`);
    if (p.reason) lines.push(`  why: ${p.reason}`);
    lines.push("");
  }
  const s = report.summary;
  lines.push(`bank ${report.bank}: ${s.listed} facts listed, ${s.pairsAsked} pairs asked in ${s.modelCalls} model calls (${s.pairsPending} candidate pairs still waiting), ${s.contradicting} contradicting`);
  for (const [cls, n] of Object.entries(s.byClass)) lines.push(`  ${cls}: ${n}`);
  lines.push(`would settle: ${s.wouldSettle} (cap ${report.settleCap}${report.firstRun ? ", the first run on this archive" : ""}); would stay open: ${s.wouldStayOpen}`);
  for (const failure of report.failures) lines.push(`failed: ${failure}`);
  lines.push("dry run: nothing was written to Hindsight or to the conflict records.");
  return lines.join("\n");
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const bank = arg("--bank");
  const calls = arg("--calls") === undefined ? CONFLICT_LIMITS.callsPerRun : Number(arg("--calls"));
  if (!bank || !Number.isInteger(calls) || calls < 1) {
    process.stderr.write("usage: conflicts-dry-run.mjs --bank <id> [--calls N] [--json]\n");
    process.exit(2);
  }
  // The imports below read the service's environment as the gate's container gives it (`run-service.mjs`), so they come after it is applied.
  const { loadInstallEnv } = await import("../../tenant/install.mjs");
  const { resolveRun } = await import("../../install/run-service.mjs");
  loadInstallEnv();
  Object.assign(process.env, resolveRun("memory-gate").env);
  const { loadTenant } = await import("../../tenant/tenant.mjs");
  const { tenantDir } = await import("../../tenant/tenant-dir.mjs");
  const { credentialReader } = await import("../../secrets/credential-reader.mjs");
  const { hindsightUrlFor, memoryPlan } = await import("./hindsight-compose.mjs");
  const { createServiceSubscription } = await import("../../providers/service-subscription.mjs");
  const { memoryModel } = await import("./memory-model.mjs");
  const { cleanupSettings } = await import("./cleanup-schedule.mjs");

  const tenant = loadTenant(tenantDir());
  const plan = memoryPlan(tenant);
  const subscription = plan ? createServiceSubscription({ tenant, serviceId: "memory" }) : null;
  const model = memoryModel(tenant, { readCredential: credentialReader(tenant), subscription });
  if (!model.call) {
    process.stderr.write(`dry run: the memory model cannot be called: ${model.reason}\n`);
    process.exit(1);
  }
  const call = bankClient({ hindsightUrl: hindsightUrlFor(), hindsightKey: credentialReader(tenant)("HINDSIGHT_API_KEY"), bank });
  const dir = process.env.MEMORY_CLEANUP_DIR ?? join(homedir(), ".local", "state", "vera", tenant.id, "memory-cleanup");
  const report = await dryRunConflicts({ call, callModel: model.call, store: createConflictStore(join(dir, "conflicts")), bank, calls, staleExperienceDays: cleanupSettings(tenant).staleExperienceDays });
  process.stdout.write(`${argv.includes("--json") ? JSON.stringify(report, null, 2) : formatReport(report)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    process.stderr.write(`dry run: ${err.message}\n`);
    process.exit(1);
  });
}
