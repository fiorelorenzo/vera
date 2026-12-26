#!/usr/bin/env node
// How long the phases of each browser call took, and the command that says where the time goes.
//
// The browser shim posts one record per `tools/call` (`guard/call-times.mjs` says what the phases are); this service keeps
// them in a JSONL file beside the decision log, in the same installation's state, and reads them back. A record is a time, a
// tool's name, how the call ended and milliseconds. Only those are written, whatever was posted: no address, text, uid,
// person, conversation or argument. The file is renamed to `.1`, over the one before, when it reaches `MAX_BYTES` or its first
// record is `MAX_AGE_MS` old, so two segments are the most there is: tens of thousands of calls, of the last two months.
//
//   node src/services/escalation/browser-times.mjs [--days 30]
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CALL_PHASES, CALL_RESULTS, toolName } from "../../../guard/call-times.mjs";

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export const defaultTimesFile = () => join(homedir(), ".local/state/agent-escalation/browser-times.jsonl");

const isMs = (n) => Number.isInteger(n) && n >= 0;

/** When the file's first record was written, in ms since the epoch; NaN when that line cannot be read. */
function startOf(file) {
  try {
    return Date.parse(JSON.parse(readFileSync(file, "utf8").split("\n", 1)[0]).ts);
  } catch {
    return NaN;
  }
}

/** @param {{ file?: string, maxBytes?: number, now?: () => Date, log?: (line: string) => void }} [opts] */
export function createTimesLog({ file = defaultTimesFile(), maxBytes = MAX_BYTES, now = () => new Date(), log = () => {} } = {}) {
  let startedAt; // of the current segment, read from it once
  return {
    file,
    /** Writes one record. Never throws: a time that could not be kept costs nothing. @returns {boolean} whether it was written */
    record(payload) {
      const { tool, result, ms, phases } = payload ?? {};
      if (typeof tool !== "string" || !CALL_RESULTS.includes(result) || !isMs(ms)) return false;
      const kept = Object.fromEntries(CALL_PHASES.filter((phase) => isMs(phases?.[phase])).map((phase) => [phase, phases[phase]]));
      const at = now();
      try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        if (existsSync(file)) {
          startedAt ??= startOf(file);
          if (statSync(file).size >= maxBytes || at.getTime() - startedAt >= MAX_AGE_MS) {
            renameSync(file, `${file}.1`);
            startedAt = undefined;
          }
        }
        appendFileSync(file, `${JSON.stringify({ ts: at.toISOString(), tool: toolName(tool), result, ms, phases: kept })}\n`, { mode: 0o600 });
        return true;
      } catch (err) {
        log(`browser times: not written (${err.message})`);
        return false;
      }
    },
  };
}

/** The records since `since` (ms since the epoch), across both segments; a torn line is skipped. */
export function readTimes(file, since = 0) {
  const records = [];
  for (const path of [`${file}.1`, file]) {
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const record = JSON.parse(line);
        if (Date.parse(record.ts) >= since) records.push(record);
      } catch {
        // skip
      }
    }
  }
  return records;
}

// Nearest rank: the value a `share` of the calls did not exceed.
const rank = (sorted, share) => sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)];
const spread = (values) => {
  const sorted = values.sort((a, b) => a - b);
  return { middle: rank(sorted, 0.5), slow: rank(sorted, 0.9) };
};

/**
 * Per tool, the busiest first. A refused call is counted and left out of the figures: it did not run, and would pull every
 * middle case down.
 */
export function summarise(records) {
  const tools = new Map();
  for (const record of records) {
    if (!tools.has(record.tool)) tools.set(record.tool, []);
    tools.get(record.tool).push(record);
  }
  return [...tools].map(([tool, all]) => {
    const ran = all.filter((r) => r.result !== "refused");
    const phases = ran.length === 0 ? [] : CALL_PHASES
      .filter((phase) => ran.some((r) => r.phases[phase] > 0))
      .map((phase) => ({ phase, ...spread(ran.map((r) => r.phases[phase] ?? 0)) }));
    return {
      tool,
      calls: all.length,
      failed: ran.filter((r) => r.result === "failed").length,
      refused: all.length - ran.length,
      total: ran.length === 0 ? null : spread(ran.map((r) => r.ms)),
      phases,
      // By the middle case, and by the 90th percentile between equals.
      longest: phases.reduce((top, p) => (!top || p.middle > top.middle || (p.middle === top.middle && p.slow > top.slow) ? p : top), null)?.phase ?? null,
    };
  }).sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
}

export function formatSummary(summary, days) {
  if (summary.length === 0) return `No browser calls recorded in the last ${days} days.`;
  const figure = ({ middle, slow }) => `${String(middle).padStart(7)} ${String(slow).padStart(7)}`;
  const lines = [`Browser calls in the last ${days} days, in milliseconds: the middle case, then the 90th percentile.`];
  for (const s of summary) {
    lines.push("", `${s.tool}: ${s.calls} calls (${s.failed} failed, ${s.refused} refused and left out of the figures)${s.longest ? `, longest phase: ${s.longest}` : ""}`);
    if (s.total) lines.push(`  ${"total".padEnd(10)}${figure(s.total)}`);
    for (const p of s.phases) lines.push(`  ${p.phase.padEnd(10)}${figure(p)}`);
  }
  return lines.join("\n");
}

function main() {
  const args = process.argv.slice(2);
  const days = args.length === 0 ? 30 : args.length === 2 && args[0] === "--days" ? Number(args[1]) : NaN;
  if (!(days > 0)) {
    console.error("usage: browser-times.mjs [--days N]");
    process.exitCode = 2;
    return;
  }
  console.log(formatSummary(summarise(readTimes(defaultTimesFile(), Date.now() - days * 24 * 60 * 60 * 1000)), days));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
