#!/usr/bin/env node
// What the conflict step (`conflicts.mjs`) would do to one archive, without doing it. Lists the bank's facts (reads only), leaves out what the mechanical
// cleanup rules would invalidate, asks the memory model about up to `--calls` batches of pairs (8 pairs each) and PRINTS each pair: its class, whether the run
// would settle it (and which memory it would invalidate) or leave it open, both texts and dates. It writes no record, no judged file, and sends Hindsight
// nothing but GET: the client it is given refuses any other method.
//
//   node src/services/memory-gate/conflicts-dry-run.mjs --bank <id> [--calls N] [--json]
//   node src/services/memory-gate/conflicts-dry-run.mjs --bank <id> --library [--library-dir <path>] [--calls N] [--json]
//   node src/services/memory-gate/conflicts-dry-run.mjs --bank <id> --recheck [--calls N] [--json]
//
// With `--recheck` it does what the run's re-check does (`conflict-recheck.mjs`) to the archive's open questions, and writes nothing: for each open question that was made without a proof
// (oldest first, at most `--calls`, default every one of them) it asks the single-pair check a new pair must pass and PRINTS the question's class and source, both texts, the two quotes the
// model gave with whether the code found each in its own text, and whether the real run would keep the question or close it as "not a contradiction on re-check", then a summary. It reads the conflict
// records and asks the memory model only: it sends Hindsight and the skills service nothing, and no proposal is refused.
//
// With `--library` it does the same for the memories against the rules and skills that reach the archive (`library-conflicts.mjs`): a person's bank against their always-on
// rules, machine notes and library skills, the group bank against the team's skills. It runs the same shortlist and the same model judgement for up to `--calls` batches (6
// candidates each) and prints, per candidate, the memory (id, date, tags, full text), the passage (file or skill, date, full text), the model's verdict and reason and what a real run
// would do (open a proposal, ask a question, wait for an open proposal, or nothing) with the rewrite it would propose. It reads the person's rules and skills through the skills service
// with the gate's bearer exactly as the real run does, but its client refuses every method but GET at the fetch, and it passes no store to write: no proposal, no record, no judged
// key, no skill edit. The lint's check of a rewrite is itself a POST, so it is not run: a real run may refuse a rewrite the lint dislikes.
// `--library-dir <path>` reads the same texts straight from a skills working copy (`people/<key>/...`, `team/...`, read only, `library-dir-client.mjs`) instead of through the service, for a service that
// does not have the maintenance routes yet; the bank's person is resolved the same way and the passages and the shortlist are the same code.
//
// It reads the same configuration as the memory gate (`server.mjs`): the tenant, the install's environment, the Hindsight key through the vault reader, the
// memory model the tenant chose. In the compose install run it inside the gate's container, as that container's `memory-gate` service would run (docs/develop/servers/hindsight.md).
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bankClient, listAll, planFacts } from "./cleanup.mjs";
import { CONFLICT_CLASSES, CONFLICT_LIMITS, confirmedChecker, createConflictStore, findConflicts } from "./conflicts.mjs";
import { LIBRARY_LIMITS, findLibraryConflicts } from "./library-conflicts.mjs";
import { RECHECK_LIMITS, recheckOpenRecords } from "./conflict-recheck.mjs";
import { kindOf } from "./library-answers.mjs";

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

/** `fetch` that only reads: any other method throws before a request is made. The skills service's client is built over it. */
export const readOnlyFetch = (fetcher = fetch) => async (url, init = {}) => {
  const method = String(init.method ?? "GET").toUpperCase();
  if (method !== "GET") throw new Error(`dry run: refused ${method} ${url}`);
  return fetcher(url, init);
};

/**
 * The memories of `bank` against the rules and skills that reach it, judged and not acted on.
 *
 * @param {object} args
 * @param {(method: string, path: string, options?: object) => Promise<any>} args.call - the bank's REST client (wrapped read-only here).
 * @param {(request: object) => Promise<object>} args.callModel
 * @param {ReturnType<typeof createConflictStore>} args.store - only read: the records and the judged pairs a real run would skip.
 * @param {ReturnType<import("./library-client.mjs").createLibraryClient>} args.library - built over `readOnlyFetch`.
 * @param {string} args.bank
 * @param {boolean} [args.group] - the group archive: compared with the team's skills.
 * @param {number} [args.calls]
 */
export async function dryRunLibrary({ call, callModel, store, library, bank, group = false, calls = LIBRARY_LIMITS.callsPerRun, staleExperienceDays = 180, now = Date.now }) {
  const read = readOnly(call);
  const facts = [];
  for (const type of ["world", "experience"]) facts.push(...(await listAll(read, "/memories/list", { query: { type }, key: "items", page: PAGE })));
  const planned = new Set(planFacts(facts, { now: now(), staleExperienceDays }).map((item) => item.id));
  const done = await findLibraryConflicts({ callModel, facts: facts.filter((f) => (f.state ?? "valid") === "valid" && !planned.has(f.id)), store, bank, group, library, dryRun: true, now, limits: { ...LIBRARY_LIMITS, callsPerRun: calls } });
  const count = (outcome) => done.candidates.filter((c) => c.outcome === outcome).length;
  return {
    bank,
    group,
    candidates: done.candidates,
    failures: done.failures,
    summary: { listed: facts.length, passages: done.passages, candidates: done.counts.libraryCandidates, candidatesPending: done.counts.libraryPending, modelCalls: done.counts.libraryModelCalls, wouldProposeRules: count("proposal"), wouldAskQuestions: count("question"), wouldWait: count("waits"), nothing: count("nothing"), noVerdict: done.counts.libraryNoVerdict, proofCalls: done.counts.libraryProofCalls, refusedByProof: done.counts.libraryUnproven, questionsSourceNewer: done.candidates.filter((c) => c.outcome === "question" && c.sourceNewer).length },
  };
}

/** The library report as text: one block per candidate with both full texts, the verdict and what a real run would do, then the summary. */
export function formatLibraryReport(report) {
  const lines = [];
  report.candidates.forEach((c, n) => {
    const v = c.verdict;
    const target = c.source.kind === "rule" ? "rule" : c.source.scope === "team" ? "team skill" : "skill";
    const what = { proposal: "WOULD OPEN A PROPOSAL to change the rule", question: c.sourceNewer ? `WOULD ASK A QUESTION about the ${target}: the ${target} was changed AFTER the memory was recorded, so the memory is likely out of date; first answer "the memory is out of date", no rewrite proposed` : `WOULD ASK A QUESTION about the ${target}`, waits: "would wait: a proposal about this passage is already open", nothing: "nothing" }[c.outcome];
    lines.push(`#${n + 1} ${what}  (overlap score ${c.score})`);
    lines.push(`  memory ${c.memory.id} (${day(c.memory.date)}${c.memory.tags.length ? `, ${c.memory.tags.join(" ")}` : ", no tags"}):`);
    lines.push(`    ${String(c.memory.text).replace(/\n/g, "\n    ")}`);
    lines.push(`  passage of ${c.source.kind === "rule" ? `rule ${c.source.name}` : `${c.source.scope === "team" ? "team skill" : "skill"} ${c.source.name}`} (last changed ${day(c.source.date)}):`);
    lines.push(`    ${String(c.source.passage).replace(/\n/g, "\n    ")}`);
    lines.push(v ? `  verdict: contradicts=${v.contradicts} sameSubject=${v.sameSubject} bothCanHold=${v.bothCanHold}${v.reason ? `  why: ${v.reason}` : ""}` : "  verdict: NONE, the model skipped this candidate");
    if (c.proof) lines.push(...proofLines(c.proof));
    if (c.proofFailed) lines.push("  the proof call failed: not judged, asked again in a real run");
    else if (v && v.contradicts && c.outcome === "nothing") lines.push(c.proof && !c.proof.ok ? "  refused by the proof: no two quotes that state different values of one attribute" : "  refused by the checks: a contradiction needs sameSubject true, bothCanHold false and a different, non-empty rewrite");
    if (c.replacement) lines.push(`  proposed rewrite of the passage:\n    ${c.replacement.replace(/\n/g, "\n    ")}`);
    lines.push("");
  });
  const s = report.summary;
  lines.push(`bank ${report.bank} (${report.group ? "group archive, against the team's skills" : "against the person's rules, notes and library skills"}): ${s.listed} facts listed, ${s.passages} passages read, ${s.candidates} candidates shown to the model in ${s.modelCalls} model calls (${s.candidatesPending} more still waiting)`);
  lines.push(`would open ${s.wouldProposeRules} rule proposals, ask ${s.wouldAskQuestions} questions (${s.questionsSourceNewer} of them because the text is newer than the memory), wait on ${s.wouldWait}; nothing for ${s.nothing}`);
  lines.push(`${s.proofCalls} contradictions the verdict kept went to the proof, ${s.refusedByProof} of them refused by it`);
  lines.push(`the model gave no verdict for ${s.noVerdict} of ${s.candidates} candidates (asked again in a real run)`);
  for (const failure of report.failures) lines.push(`failed: ${failure}`);
  lines.push("dry run: nothing was written to Hindsight, to the conflict records or to the skills service (no proposal, no edit); the lint's check of a rewrite was not run.");
  return lines.join("\n");
}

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
    unproven: done.unproven,
    failures: done.failures,
    summary: { listed: facts.length, pairsAsked: done.counts.conflictPairsJudged, modelCalls: done.counts.conflictModelCalls, pairsPending: done.counts.conflictPairsPending, verdictsMisaligned: done.counts.conflictVerdictsMisaligned, confirmCalls: done.counts.conflictConfirmCalls, proofCalls: done.counts.conflictProofCalls, unproven: done.unproven.length, contradicting: done.proposals.length, byClass, wouldSettle: settled, wouldStayOpen: done.proposals.length - settled },
  };
}

/** The proof of a pair as lines: the attribute, each quote with whether the code found it in its own text, and the terms they share. */
function proofLines(proof) {
  const quote = (text, found, side) => (text ? `"${clip(text, 200)}" (${found ? `found in ${side}` : `NOT a valid span of ${side}`})` : "none given");
  return [
    `  proof: ${proof.ok ? "passed" : "FAILED"}${proof.attribute ? `, attribute: ${proof.attribute}` : ""}`,
    `    value of A: ${proof.valueA ? `"${clip(proof.valueA, 80)}"` : "none given"}; value of B: ${proof.valueB ? `"${clip(proof.valueB, 80)}"` : "none given"}`,
    `    quote of A: ${quote(proof.quoteA, proof.foundA, "A")}`,
    `    quote of B: ${quote(proof.quoteB, proof.foundB, "B")}`,
    `    shared terms: ${proof.sharedTerms.join(", ") || "none"}`,
  ];
}

/**
 * What the re-check would do to the open questions of `bank`, and nothing of it done: the same single-pair check on the same records in the same order, no write, no proposal refused.
 *
 * @param {object} args
 * @param {(request: object) => Promise<object>} args.callModel
 * @param {ReturnType<typeof createConflictStore>} args.store - only read.
 * @param {string} args.bank
 * @param {number} [args.calls] - at most this many questions are checked (default: every open question made without a proof).
 */
export async function dryRunRecheck({ callModel, store, bank, calls = Infinity, now = Date.now }) {
  const done = await recheckOpenRecords({ store, bank, callModel, dryRun: true, now, limits: { ...RECHECK_LIMITS, callsPerRun: calls } });
  const count = (outcome) => done.results.filter((r) => r.outcome === outcome).length;
  return {
    bank,
    results: done.results.map(({ record, proof, outcome }) => ({
      id: record.id,
      kind: kindOf(record),
      class: record.class,
      source: record.source ?? "scan",
      undone: Boolean(record.undoneAt),
      a: record.a,
      b: record.b,
      proof,
      outcome,
    })),
    failures: done.failures,
    summary: { checked: done.counts.conflictsRechecked, wouldStay: count("stays"), wouldDismiss: count("dismiss"), failed: count("failed"), stillWaiting: done.counts.conflictsRecheckPending, alreadyProven: done.skipped.proven, putOff: done.skipped.putOff, reopened: done.skipped.reopened },
  };
}

/** The re-check report as text: one block per open question, then the summary. */
export function formatRecheckReport(report) {
  const lines = [];
  for (const r of report.results) {
    const what = { stays: "STAYS an open question", dismiss: "WOULD BE CLOSED as not a contradiction on re-check", failed: "the model call failed, left as it is" }[r.outcome];
    lines.push(`${what}  (${r.class}, ${r.source}${r.kind === "memory" ? "" : `, against a ${r.kind}`}${r.undone ? ", undone earlier" : ""}) ${r.id}`);
    lines.push(`  ${r.kind === "memory" ? "older" : "memory"} ${r.a.id} (${day(r.a.date)}): ${clip(r.a.text)}`);
    lines.push(`  ${r.kind === "memory" ? "newer" : "passage"} ${r.b.id} (${day(r.b.date)}): ${clip(r.b.text)}`);
    if (r.proof) lines.push(...proofLines(r.proof));
    lines.push("");
  }
  const s = report.summary;
  lines.push(`bank ${report.bank}: ${s.checked} open questions checked again, ${s.wouldStay} would stay, ${s.wouldDismiss} would be closed as not a contradiction, ${s.failed} model calls failed`);
  lines.push(`left out: ${s.alreadyProven} already proven, ${s.putOff} put off by the person, ${s.reopened} reopened by the person; ${s.stillWaiting} more still waiting for another run`);
  for (const failure of report.failures) lines.push(`failed: ${failure}`);
  lines.push("dry run: nothing was written to Hindsight, to the conflict records or to the skills service.");
  return lines.join("\n");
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
    if (p.proof) lines.push(...proofLines(p.proof));
    lines.push(`  attribute: ${p.attribute || "none named"}`);
    lines.push(`  quote of the newer: ${p.replacingQuote ? `"${clip(p.replacingQuote, 200)}" (${p.quoteFound ? "found in the newer memory" : "NOT a valid span of the newer memory"})` : "none given"}`);
    if (p.confirm) {
      const c = p.confirm;
      lines.push(`  confirm pass: ${c.ok ? "passed" : "FAILED, stays open"}`);
      lines.push(`    older quote: ${c.oldQuote ? `"${clip(c.oldQuote, 200)}" (${c.oldFound ? "found in the older memory" : "NOT a valid span of the older memory"})` : "none given"}`);
      lines.push(`    newer quote: ${c.newQuote ? `"${clip(c.newQuote, 200)}" (${c.newFound ? "found in the newer memory" : "NOT a valid span of the newer memory"})` : "none given"}`);
      lines.push(`    shared terms: ${c.sharedTerms.join(", ") || "none"}; shared rare entities: ${c.sharedEntities.join(", ") || "none"}`);
    } else if (p.confirm === null) lines.push("  confirm pass: the model call failed, stays open");
    if (p.reason) lines.push(`  why: ${p.reason}`);
    lines.push("");
  }
  for (const p of report.unproven ?? []) {
    lines.push(`[${p.class}] NOT A QUESTION: the verdict called it a contradiction and the proof refused it  (${p.source}, priority ${p.priority})`);
    lines.push(`  older ${p.a.id} (${day(p.a.date)}): ${clip(p.a.text)}`);
    lines.push(`  newer ${p.b.id} (${day(p.b.date)}): ${clip(p.b.text)}`);
    lines.push(...proofLines(p.proof));
    if (p.reason) lines.push(`  why the verdict said so: ${p.reason}`);
    lines.push("");
  }
  const s = report.summary;
  lines.push(`bank ${report.bank}: ${s.listed} facts listed, ${s.pairsAsked} pairs asked in ${s.modelCalls} model calls (${s.pairsPending} candidate pairs still waiting), ${s.contradicting + s.unproven} called a contradiction by the verdict, ${s.unproven} of them refused by the proof (${s.proofCalls} proof calls), ${s.contradicting} would be questions; ${s.verdictsMisaligned} verdicts dropped for ids that were not their pair's, ${s.confirmCalls} confirm calls`);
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
  const library = argv.includes("--library");
  const recheck = argv.includes("--recheck");
  const calls = arg("--calls") === undefined ? (recheck ? Infinity : library ? LIBRARY_LIMITS.callsPerRun : CONFLICT_LIMITS.callsPerRun) : Number(arg("--calls"));
  if (!bank || (library && recheck) || (calls !== Infinity && (!Number.isInteger(calls) || calls < 1))) {
    process.stderr.write("usage: conflicts-dry-run.mjs --bank <id> [--library [--library-dir <path>] | --recheck] [--calls N] [--json]\n");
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
  const { createPersonJobs } = await import("../../providers/person-jobs.mjs");
  const { createJobLedger } = await import("../../providers/job-ledger.mjs");
  const { createHeadPeople, createMemoryPayer } = await import("./payer.mjs");
  const { readMemoryGateKey } = await import("./gate-key.mjs");
  const { credentialRootFor } = await import("../../render/render-env.mjs");
  const { clientsDir } = await import("../../tenant/install.mjs");
  const { cleanupSettings } = await import("./cleanup-schedule.mjs");

  const tenant = loadTenant(tenantDir());
  const plan = memoryPlan(tenant);
  const subscription = plan ? createServiceSubscription({ tenant, serviceId: "memory" }) : null;
  // A person's archive is read on a model of theirs, as the cleanup reads it (`payer.mjs`); the dry run's calls are theirs in the ledger too.
  const headKey = readMemoryGateKey(credentialRootFor(tenant, clientsDir()));
  const jobs = createPersonJobs({ tenant: () => tenant, aud: "memory", bearer: () => headKey, ledger: createJobLedger({ token: () => headKey }) });
  const session = await createMemoryPayer({ tenant: () => tenant, jobs, people: createHeadPeople({ token: () => headKey }) }).session(bank);
  const model = session ? { call: session.call } : memoryModel(tenant, { readCredential: credentialReader(tenant), subscription });
  if (!model.call) {
    process.stderr.write(`dry run: the memory model cannot be called: ${model.reason}\n`);
    process.exit(1);
  }
  const call = bankClient({ hindsightUrl: hindsightUrlFor(), hindsightKey: credentialReader(tenant)("HINDSIGHT_API_KEY"), bank });
  const dir = process.env.MEMORY_CLEANUP_DIR ?? join(homedir(), ".local", "state", "vera", tenant.id, "memory-cleanup");
  const store = createConflictStore(join(dir, "conflicts"));
  if (recheck) {
    const out = await dryRunRecheck({ callModel: model.call, store, bank, calls });
    process.stdout.write(`${argv.includes("--json") ? JSON.stringify(out, null, 2) : formatRecheckReport(out)}\n`);
    return;
  }
  if (library) {
    const { createLibraryClient } = await import("./library-client.mjs");
    const { createLibraryDirClient } = await import("./library-dir-client.mjs");
    const { groupBank, personKeyOfBank } = await import("../../tenant/memory-bank.mjs");
    const dirArg = arg("--library-dir");
    if (argv.includes("--library-dir") && !dirArg) {
      process.stderr.write("dry run: --library-dir needs a path\n");
      process.exit(2);
    }
    if (!dirArg && (!tenant.features.skills || !tenant.skills || !tenant.credentials.SKILLS_API_KEY)) {
      process.stderr.write("dry run: this installation has no skills service (features.skills and the SKILLS_API_KEY credential)\n");
      process.exit(1);
    }
    const personKeyOf = (named) => personKeyOfBank(tenant, named);
    const client = dirArg
      ? createLibraryDirClient({ dir: dirArg, personKeyOf })
      : createLibraryClient({ url: `http://127.0.0.1:${tenant.skills.port}`, token: () => credentialReader(tenant)("SKILLS_API_KEY"), personKeyOf, fetch: readOnlyFetch() });
    const group = groupBank(tenant) === bank;
    if (!group && !client.hasLibrary(bank)) {
      process.stderr.write(`dry run: ${bank} is neither the group archive nor a person's archive with a library\n`);
      process.exit(1);
    }
    const out = await dryRunLibrary({ call, callModel: model.call, store, library: client, bank, group, calls, staleExperienceDays: cleanupSettings(tenant).staleExperienceDays });
    process.stdout.write(`${argv.includes("--json") ? JSON.stringify(out, null, 2) : formatLibraryReport(out)}\n`);
    return;
  }
  const report = await dryRunConflicts({ call, callModel: model.call, store, bank, calls, staleExperienceDays: cleanupSettings(tenant).staleExperienceDays });
  process.stdout.write(`${argv.includes("--json") ? JSON.stringify(report, null, 2) : formatReport(report)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    process.stderr.write(`dry run: ${err.message}\n`);
    process.exit(1);
  });
}
