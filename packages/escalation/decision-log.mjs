#!/usr/bin/env node
// LOR-514: one append-only row per gated decision, so "what ran while I was away" has an answer.
//
// The gate records live in the gate store, one per question, and nothing logged the calls that
// were never questioned or were refused outright. This is that log: every call the browser gate
// decides on (allowed, gated, refused, approved) and every answer it learns (approved, declined)
// gets a row, written BEFORE the answer leaves the gate (audit-before-act: if the row cannot be
// written, the caller refuses the action, see `browser-gate-route.mjs`), and a second row once
// the shim reports how the call ended (ok, failed).
//
// Store: a JSONL file, 0600, under the escalation service's own state directory (the same
// `~/.local/state/agent-escalation/` that holds `state.json`), rotated by size. LOR-421's
// "audit log proven append-only" is a different thing: it is the LibreChat fork's Mongo
// `AuditLog`, whose append-only hooks guard what happens INSIDE the head. A decision of the
// browser gate happens in this host process, which has no Mongo connection and must keep
// deciding when Mongo is down, so a host file the process opens with `O_APPEND` and never
// rewrites is the mechanism that fits; it is append-only by construction here, not tamper-proof
// against the account that owns it.
//
// What a row never holds is an argument value: a fill value or a script is where a password or a
// token appears. It carries the SHA-256 prefix and the length of the arguments instead, enough
// to tell two calls apart and to check a suspect value against a row, nothing to read back.
//
// Who started the run (`initiator`) is not a field a tool call can set: the caller passes the
// kind the shim derived from the environment its launcher gave it (`mcp-shim.mjs`), and a value
// outside the four kinds is stored as `unknown`, never trusted.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, linkSync, writeFileSync, writeSync, ftruncateSync, fstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// `machine-raw-cdp` (LOR-932): a coding agent on a connected machine driving a profile through the broker's raw door, which the shim's gate never sees; its rows are the trail.
export const INITIATORS = ["person", "worker", "scheduled", "memory", "machine-raw-cdp"];
export const VERDICTS = ["allowed", "gated", "refused", "approved", "declined"];
export const OUTCOMES = ["ok", "failed"];

export function defaultDecisionLogFile() {
  return process.env.BROWSER_DECISION_LOG || join(homedir(), ".local/state/agent-escalation/browser-decisions.jsonl");
}

export function normaliseInitiator(kind) {
  return INITIATORS.includes(kind) ? kind : "unknown";
}

/** The keyed hash and length of the arguments, never the arguments. */
export function argsFingerprint(args, key) {
  const text = JSON.stringify(args ?? {});
  const mac = key ? createHmac("sha256", key) : createHash("sha256");
  return { argsHash: mac.update(text).digest("hex").slice(0, 16), argsLen: text.length };
}

// A reset link or a magic link carries its secret in the path as often as in the query.
function safeSegment(seg) {
  if (seg.length <= 24 && !/\d{6,}/.test(seg)) return seg;
  return `~${createHash("sha256").update(seg).digest("hex").slice(0, 8)}`;
}

// Where the call acts, without a value that could be a secret: the URL it navigates to with its
// query and fragment dropped (a token travels in the query), the snapshot uid, the hosts open.
export function describeTarget({ args, pages } = {}) {
  const a = args && typeof args === "object" ? args : {};
  let url = null;
  if (typeof a.url === "string") {
    try {
      const u = new URL(a.url);
      url = `${u.origin}${u.pathname.split("/").map(safeSegment).join("/")}`;
    } catch {
      url = null;
    }
  }
  const hosts = new Set();
  for (const p of Array.isArray(pages) ? pages : []) {
    try {
      const host = new URL(p?.url).host;
      if (host) hosts.add(host);
    } catch {
      // about:blank and the like name no host.
    }
  }
  return { url, uid: typeof a.uid === "string" ? a.uid : null, hosts: [...hosts].sort() };
}

/**
 * @param {{ file?: string, maxBytes?: number, keep?: number, now?: () => Date }} [opts]
 */
export function createDecisionLog({ file = defaultDecisionLogFile(), maxBytes = Number(process.env.BROWSER_DECISION_LOG_MAX_BYTES ?? 5 * 1024 * 1024), keep = 5, now = () => new Date() } = {}) {
  function rotateIfFull() {
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      return;
    }
    if (size < maxBytes) return;
    // file.(keep-1) is overwritten by rename, which is the oldest segment leaving.
    for (let i = keep - 1; i >= 1; i--) {
      const from = i === 1 ? file : `${file}.${i - 1}`;
      if (existsSync(from)) renameSync(from, `${file}.${i}`);
    }
  }

  // Created on first use, 0600, beside the log it protects. Exactly 32 bytes or nothing: a key of
  // any other length (an empty file left by a crash, a torn write) would make the fingerprint
  // effectively unkeyed, so it is refused, never cached, and the append that needed it throws.
  // Created atomically (written whole to a temp file, then linked into place) so a second process
  // can never read a half-written key; the loser of the race reads the winner's.
  let hmacKey = null;
  function readKey(keyFile) {
    const k = readFileSync(keyFile);
    if (k.length !== 32) throw new Error(`decision log: ${keyFile} is ${k.length} bytes, not 32`);
    return k;
  }
  function key() {
    if (hmacKey) return hmacKey;
    const keyFile = `${file}.key`;
    if (!existsSync(keyFile)) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${keyFile}.${process.pid}.${randomUUID()}.tmp`;
      writeFileSync(tmp, randomBytes(32), { mode: 0o600, flag: "wx" });
      try {
        linkSync(tmp, keyFile);
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      } finally {
        unlinkSync(tmp);
      }
    }
    hmacKey = readKey(keyFile);
    return hmacKey;
  }

  return {
    file,
    /**
     * Appends one row and returns its id. THROWS if the row was not written: the caller must
     * treat that as "do not act".
     * @param {{ event?: "call"|"answer"|"outcome"|"raw", tool: string, verdict: string, outcome?: string|null,
     *   initiator?: string, runId?: string|null, class?: string|null, args?: unknown, pages?: unknown[],
     *   decisionId?: string|null, person?: string|null, profile?: string|null, machine?: string|null, note?: string|null }} row
     */
    append(row) {
      if (!VERDICTS.includes(row.verdict)) throw new Error(`decision log: unknown verdict ${row.verdict}`);
      if (row.outcome != null && !OUTCOMES.includes(row.outcome)) throw new Error(`decision log: unknown outcome ${row.outcome}`);
      const id = randomUUID();
      const record = {
        v: 1,
        id,
        ts: now().toISOString(),
        event: row.event ?? "call",
        tool: String(row.tool ?? "unknown"),
        class: row.class ?? null,
        target: describeTarget({ args: row.args, pages: row.pages }),
        ...argsFingerprint(row.args, key()),
        verdict: row.verdict,
        outcome: row.outcome ?? null,
        initiator: normaliseInitiator(row.initiator),
        runId: row.runId ? String(row.runId).slice(0, 80) : null,
        decisionId: row.decisionId ?? null,
        person: row.person ? String(row.person).slice(0, 120) : null,
        profile: row.profile ? String(row.profile).slice(0, 80) : null,
        machine: row.machine ? String(row.machine).slice(0, 80) : null,
        note: row.note ? String(row.note).slice(0, 200) : null,
      };
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      rotateIfFull();
      const fd = openSync(file, "a", 0o600);
      try {
        const line = Buffer.from(`${JSON.stringify(record)}\n`);
        const before = fstatSync(fd).size;
        try {
          let written = 0;
          while (written < line.length) {
            const n = writeSync(fd, line, written);
            if (n <= 0) throw new Error("decision log: short write");
            written += n;
          }
        } catch (err) {
          // A torn fragment left in place would swallow the next row (it would be appended to it
          // and unreadable to a reader), so the file goes back to its size before this row.
          try {
            ftruncateSync(fd, before);
          } catch {
            // Last resort: end the fragment so the next row starts on its own line.
            try {
              writeSync(fd, "\n");
            } catch {
              // Nothing more can be done; the throw below refuses the action either way.
            }
          }
          throw err;
        }
      } finally {
        closeSync(fd);
      }
      return id;
    },
  };
}

/**
 * The last `n` rows, oldest first, across the live file and the rotated segment before it.
 * A line that does not parse is skipped, never fatal: the log is read to answer a question.
 */
export function readLast(file, n = 20, { initiator = null } = {}) {
  const rows = [];
  for (const path of [`${file}.1`, file]) {
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (!initiator || row.initiator === initiator) rows.push(row);
      } catch {
        // skip
      }
    }
  }
  return rows.slice(-n);
}

export function formatRow(r) {
  const where = r.target?.url ?? (r.target?.hosts?.join(",") || "-");
  const result = r.outcome ? ` ${r.outcome}` : "";
  const run = r.runId ? ` run=${r.runId}` : "";
  return `${r.ts} ${r.event.padEnd(7)} ${r.initiator.padEnd(9)} ${r.verdict}${result} ${r.tool} ${where}${r.class ? ` [${r.class}]` : ""}${run}`;
}

// `node decision-log.mjs tail [N] [--initiator worker] [--json]`: what the gate decided, newest last.
function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd !== "tail") {
    console.error("usage: decision-log.mjs tail [N] [--initiator person|worker|scheduled|memory] [--json]");
    process.exitCode = 2;
    return;
  }
  const flag = (name) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : null;
  };
  const asJson = rest.includes("--json");
  const n = Number(rest.find((a, i) => /^\d+$/.test(a) && rest[i - 1] !== "--initiator") ?? 20);
  for (const row of readLast(defaultDecisionLogFile(), n, { initiator: flag("initiator") })) {
    console.log(asJson ? JSON.stringify(row) : formatRow(row));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
