// A model call for the code reader's research, made here because this service holds the providers' keys and the code reader, which
// runs git over repositories nobody has to trust, holds none (docs/develop/servers/websearch.md, "The research relay").
//
// The planning service asks here too, to judge which cards of a board a plan's proposal repeats (`planning/overlap.mjs`): it
// reads trackers nobody has to trust, and holds no key either.
//
// What a caller must present: the relay's own key (`model-relay.key`, given to this service and those two and accepted nowhere
// else) and the identity the head signed for the call it is made for, audience `code-read` or `planning`, forwarded as it came. What it gets is one plain model
// call on the research job's model and account of that person, booked to them and the project: no tool, no web search, no choice
// of model, the answer's length capped. The provider's call is given up when the connection closes.
//
// Calls at once and money in an hour are bounded here, outside the process that asks. A caller that is not what it should be holds no
// key to sign with: it can name only the people whose calls reach it, while their identity lives. A person's bound is by the address
// their model access follows, not by the id. A call's dearest price is set aside before it is made and replaced by what it
// cost: one that starts and never comes back keeps it.
import { timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { IDENTITY_HEADER, verifyIdentity } from "../../secrets/identity.mjs";
import { readServiceIdentityKey } from "../../secrets/identity-service.mjs";
import { unpricedUsd } from "../../shared/research/steps.mjs";

export const RELAY_PATH = "/v1/research/model";
/** The services whose calls ask here: what the head signed for them is what the relay takes. */
const CALLERS = ["code-read", "planning"];
export const MODEL_RELAY_KEY_FILE = "model-relay.key";
/** The installation's spend of the last hour, in the services' state (no person in it); left out of a backup. */
export const RELAY_SPEND_FILE = "research-relay-spend.json";
/** Where this service answers on the installation's loopback (`values.ports.websearch`). */
export const RELAY_URL = "http://127.0.0.1:8320";

export const RELAY_LIMITS = Object.freeze({
  maxTokens: 4_000,
  timeoutMs: 90_000,
  bodyBytes: 256 * 1024,
  messages: 4,
  /** Calls of one person in flight (a run has at most five readers), and of everybody (three runs at once). */
  atOnce: 5,
  atOnceInAll: 15,
  /** The runs' worth of money one person, and everybody, may spend in an hour, each run being every reader at its own limit. */
  runsAnHour: 4,
  runsAnHourInAll: 12,
});
const HOUR_MS = 3600_000;

const sameKey = (given, expected) => {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > RELAY_LIMITS.bodyBytes) return null;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

/** The call the body asks for, rebuilt from its plain parts alone: whatever else it names is not passed on. Null when it is none. */
function plainCall(body) {
  if (typeof body?.system !== "string" || !Array.isArray(body.messages) || !body.messages.length || body.messages.length > RELAY_LIMITS.messages) return null;
  if (!body.messages.every((each) => (each?.role === "user" || each?.role === "assistant") && typeof each.content === "string" && each.content)) return null;
  const within = (value, max) => (Number.isInteger(value) && value > 0 ? Math.min(value, max) : max);
  return {
    system: body.system,
    messages: body.messages.map(({ role, content }) => ({ role, content })),
    maxTokens: within(body.maxTokens, RELAY_LIMITS.maxTokens),
    timeoutMs: within(body.timeoutMs, RELAY_LIMITS.timeoutMs),
  };
}

/** The entries `{ at, usd }` of the last hour that a file holds, or none. */
function spentIn(file) {
  try {
    const held = JSON.parse(readFileSync(file, "utf8"));
    return held.filter((each) => Number.isFinite(each?.at) && Number.isFinite(each?.usd) && each.usd >= 0).map(({ at, usd }) => ({ at, usd }));
  } catch {
    return [];
  }
}

const sum = (entries) => entries.reduce((total, each) => total + each.usd, 0);

/**
 * The handler of `POST RELAY_PATH`.
 *
 * @param {object} deps
 * @param {() => import("../../tenant/tenant.mjs").Tenant} deps.tenant read at each call.
 * @param {{ open: Function }} deps.jobs this service's `createPersonJobs`.
 * @param {() => string | null} deps.key the relay's key, or null where research on code is not on.
 * @param {(tenantId: string) => object | null} [deps.verifier]
 * @param {string} [deps.spendFile] where the installation's hour is kept across restarts (the service idles out); in memory without it.
 */
export function createModelRelay({ tenant: tenantNow, jobs, key, verifier = readServiceIdentityKey, spendFile, now = Date.now, log = () => {} }) {
  const lastHour = (entries) => entries.filter((each) => now() - each.at < HOUR_MS);
  const everybody = { running: 0, spent: spendFile ? spentIn(spendFile) : [] };
  /** Address -> `{ running, spent }`, in memory: a restart forgets a person's own hour, never the installation's. */
  const people = new Map();
  const of = (email) => {
    const held = people.get(email) ?? { running: 0, spent: [] };
    held.spent = lastHour(held.spent);
    people.set(email, held);
    return held;
  };
  function keep() {
    everybody.spent = lastHour(everybody.spent);
    if (!spendFile) return;
    try {
      mkdirSync(dirname(spendFile), { recursive: true, mode: 0o700 });
      writeFileSync(`${spendFile}.new`, JSON.stringify(everybody.spent.map(({ at, usd }) => ({ at, usd }))), { mode: 0o600 });
      renameSync(`${spendFile}.new`, spendFile);
    } catch (error) {
      log(`the research spend could not be written: ${error.message}`);
    }
  }
  const drop = (entries, entry) => {
    const at = entries.indexOf(entry);
    if (at !== -1) entries.splice(at, 1);
  };

  /** A person's own hour goes (`erase`); the installation's names nobody and stays. */
  relay.erasePerson = (email) => people.delete(String(email).toLowerCase());
  relay.holds = (email) => people.has(String(email).toLowerCase());
  return relay;

  async function relay(req, res) {
    const send = (status, body) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const stop = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) stop.abort();
    });
    if (req.method !== "POST") return send(405, { message: "method not allowed" });
    const expected = key();
    const bearer = String(req.headers.authorization ?? "");
    if (!expected || !bearer.startsWith("Bearer ") || !sameKey(bearer.slice(7), expected)) return send(401, { message: "unauthorized" });
    const tenant = tenantNow();
    const signed = req.headers[IDENTITY_HEADER];
    const who = verifyIdentity(signed, verifier(tenant.id), { aud: CALLERS });
    if (!who.ok || !who.identity.project) return send(401, { message: "the call names no person in a project" });
    const call = plainCall(await readBody(req));
    if (!call) return send(400, { message: "not a model call" });

    const { email, voice, project } = who.identity;
    const { readers, usd } = tenant.codeReader.research;
    const mine = of(email);
    everybody.spent = lastHour(everybody.spent);
    // No await from these checks to the reservation: calls that arrive together see each other.
    if (mine.running >= RELAY_LIMITS.atOnce) return send(429, { message: "too many research calls of yours at once" });
    if (everybody.running >= RELAY_LIMITS.atOnceInAll) return send(429, { message: "too many research calls at once: try again in a moment" });
    if (sum(mine.spent) >= readers * usd * RELAY_LIMITS.runsAnHour) return send(429, { message: "your research has spent what an hour allows: try again later" });
    if (sum(everybody.spent) >= readers * usd * RELAY_LIMITS.runsAnHourInAll) return send(429, { message: "research has spent what an hour allows here: try again later" });
    const chars = call.messages.reduce((total, each) => total + each.content.length, call.system.length);
    const reserved = { at: now(), usd: unpricedUsd({ inputTokens: Math.ceil(chars / 4), outputTokens: call.maxTokens }) };
    mine.spent.push(reserved);
    everybody.spent.push(reserved);
    mine.running += 1;
    everybody.running += 1;
    keep();
    let started = false;
    try {
      const session = await jobs.open({ job: "research", identity: signed, audiences: CALLERS, voice, projectId: project });
      if (stop.signal.aborted) return;
      started = true;
      const out = await session.call({ ...call, signal: stop.signal });
      reserved.usd = out.costUsd ?? unpricedUsd(out.usage);
      send(200, {
        content: out.content.filter((block) => block.type === "text"),
        stopReason: out.stopReason,
        usage: out.usage,
        costUsd: out.costUsd,
        plan: session.provider.kind === "subscription",
      });
    } catch (error) {
      if (stop.signal.aborted) return;
      // A job that waits says why in words a person can act on; a provider's error has the keys scrubbed out of it.
      log(`research call failed: ${String(error.message).slice(0, 200)}`);
      send(error.name === "JobWaitingError" ? 429 : 502, { message: String(error.message).slice(0, 300) });
    } finally {
      // Nothing was asked of a provider: nothing is owed. A call that started and did not come back may still be billed.
      if (!started) {
        drop(mine.spent, reserved);
        drop(everybody.spent, reserved);
      }
      mine.running -= 1;
      everybody.running -= 1;
      keep();
    }
  }
}
