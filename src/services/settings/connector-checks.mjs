// LOR-785: two tiny files of the connector wizards, kept in the service's scratch folder (never in the tenant's repository: they hold no
// configuration, only what the service saw).
//
//   connector-checks.json   the last check of each connector: when, whether it passed, how many tools it listed, how many of them ask first,
//                           which of our codes it failed with, and what its one read call found. `{ [serverName]: { at, ok, tools?, asks?,
//                           code?, reason?, call? } }`. Nothing a connector said is kept, only our own summary of it.
//   connector-pending.json  the custom OAuth connectors a person just added whose tools could not be listed before sign-in, so their
//                           classification (`POST /v1/connectors/<name>/classify`) is still to come: `{ [serverName]: { by, at } }`.
//
// Both are bounded (at most 200 servers, every string clipped), written whole to a temporary file and renamed into place, and read
// back only for the servers that still exist: an entry of a connector taken out of the configuration is dropped on the next read.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const MAX_SERVERS = 200;
const MAX_REASON = 300;
const MAX_CODE = 40;
const MAX_COUNT = 100_000;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]+/g;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const clip = (text, max) => text.replace(CONTROL, " ").trim().slice(0, max);
const count = (value) => (Number.isInteger(value) && value >= 0 && value <= MAX_COUNT ? value : undefined);

/**
 * The summary of a check as it is kept: booleans, small whole numbers and short strings, the keys this file knows and no others.
 * Returns null when it is not a check (no boolean `ok`).
 * @param {unknown} body
 * @returns {{ ok: boolean, tools?: number, asks?: number, code?: string, reason?: string, call?: { ok: boolean, count?: number } } | null}
 */
export function checkSummary(body) {
  if (!isObject(body) || typeof body.ok !== "boolean") return null;
  const tools = count(body.tools);
  const asks = count(body.asks);
  const code = typeof body.code === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(body.code) ? body.code : undefined;
  const reason = typeof body.reason === "string" && clip(body.reason, MAX_REASON) !== "" ? clip(body.reason, MAX_REASON) : undefined;
  let call;
  if (isObject(body.call) && typeof body.call.ok === "boolean") {
    const found = count(body.call.count);
    call = { ok: body.call.ok, ...(found === undefined ? {} : { count: found }) };
  }
  return { ok: body.ok, ...(tools === undefined ? {} : { tools }), ...(asks === undefined ? {} : { asks }), ...(code === undefined ? {} : { code }), ...(reason === undefined ? {} : { reason }), ...(call === undefined ? {} : { call }) };
}

function load(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function save(file, all) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(all)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/** Keeps the newest `MAX_SERVERS` entries by `at`. */
function bounded(all) {
  const names = Object.keys(all);
  if (names.length <= MAX_SERVERS) return all;
  const newest = names.sort((a, b) => String(all[b]?.at ?? "").localeCompare(String(all[a]?.at ?? ""))).slice(0, MAX_SERVERS);
  return Object.fromEntries(newest.map((name) => [name, all[name]]));
}

/**
 * @param {{ file: string, now?: () => Date }} options
 */
export function openConnectorChecks({ file, now = () => new Date() }) {
  return {
    /** The last check of each of `names` that has one. */
    read(names) {
      const all = load(file);
      const out = {};
      for (const name of names) {
        const entry = Object.hasOwn(all, name) ? all[name] : undefined;
        if (isObject(entry) && typeof entry.at === "string" && typeof entry.ok === "boolean") out[name] = entry;
      }
      return out;
    },
    /** Keeps the outcome of a check of `name`: `result` is a test's answer or a check's body, reduced to `checkSummary`. Returns what was kept, or null. */
    record(name, result) {
      const summary = checkSummary(result);
      if (summary === null || typeof name !== "string" || name === "") return null;
      const entry = { at: now().toISOString(), ...summary };
      const all = load(file);
      all[name] = entry;
      save(file, bounded(all));
      return entry;
    },
  };
}

/**
 * @param {{ file: string, now?: () => Date }} options
 */
export function openConnectorPending({ file, now = () => new Date() }) {
  return {
    /** Notes that `by` (an email) just added the connector `name`, whose tools are still to be classified. */
    add(name, by) {
      const all = load(file);
      all[name] = { by: clip(String(by ?? ""), 320), at: now().toISOString() };
      save(file, bounded(all));
    },
    /** The record of `name`, or null. */
    get(name) {
      const all = load(file);
      const entry = Object.hasOwn(all, name) ? all[name] : undefined;
      return isObject(entry) && typeof entry.by === "string" ? { by: entry.by, at: String(entry.at ?? "") } : null;
    },
    remove(name) {
      const all = load(file);
      if (!Object.hasOwn(all, name)) return;
      delete all[name];
      save(file, all);
    },
    /** Drops the records of connectors that are no longer among `names`. */
    prune(names) {
      const all = load(file);
      const keep = new Set(names);
      const gone = Object.keys(all).filter((name) => !keep.has(name));
      if (gone.length === 0) return;
      for (const name of gone) delete all[name];
      save(file, all);
    },
  };
}

/**
 * What is wrong with the body of a check someone posts, in words, or null: the strict form of `checkSummary` (a key it knows with a value of the
 * wrong kind is refused, where `checkSummary` would drop it). Keys it does not know are not an error; they are dropped.
 */
export function checkProblem(body) {
  if (!isObject(body)) return "send the check as an object";
  if (typeof body.ok !== "boolean") return "`ok` is true or false";
  for (const field of ["tools", "asks"]) if (body[field] !== undefined && count(body[field]) === undefined) return `\`${field}\` is a whole number of at most ${MAX_COUNT}`;
  if (body.code !== undefined && !(typeof body.code === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(body.code))) return `\`code\` is a short lower-case word of at most ${MAX_CODE} characters`;
  if (body.reason !== undefined && !(typeof body.reason === "string" && body.reason.length <= 2000)) return "`reason` is a short text";
  if (body.call !== undefined) {
    if (!isObject(body.call) || typeof body.call.ok !== "boolean") return "`call` is { ok: true|false, count? }";
    if (body.call.count !== undefined && count(body.call.count) === undefined) return `\`call.count\` is a whole number of at most ${MAX_COUNT}`;
  }
  return null;
}
