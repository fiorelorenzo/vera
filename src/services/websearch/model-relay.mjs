// A model call for the code reader's research, made here because this service holds the providers' keys and the code reader, which
// runs git over repositories nobody has to trust, holds none (docs/servers/websearch.md, "The research relay").
//
// What a caller must present: the relay's own key (`model-relay.key`, given to this service and the code reader and accepted nowhere
// else) and the identity of the person whose research it is, audience `code-read`. What it gets is one plain model call on the
// research job's model and account of that person, booked to them and the project: no tool, no web search, no choice of model, the
// answer's length capped. Calls at once and money in an hour are bounded per person here, so a caller that is not what it should be
// cannot spend without end. The provider's call is given up when the connection closes.
import { timingSafeEqual } from "node:crypto";
import { IDENTITY_HEADER, verifyIdentity } from "../../secrets/identity.mjs";
import { readServiceIdentityKey } from "../../secrets/identity-service.mjs";
import { unpricedUsd } from "../../shared/research/steps.mjs";

export const RELAY_PATH = "/v1/research/model";
export const MODEL_RELAY_KEY_FILE = "model-relay.key";
/** Where this service answers on the installation's loopback (`values.ports.websearch`). */
export const RELAY_URL = "http://127.0.0.1:8320";

export const RELAY_LIMITS = Object.freeze({
  maxTokens: 4_000,
  timeoutMs: 90_000,
  bodyBytes: 256 * 1024,
  messages: 4,
  /** Calls of one person in flight: a run has at most five readers. */
  atOnce: 5,
  /** The runs' worth of money one person may spend in an hour, each run being every reader at its own limit. */
  runsAnHour: 4,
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

/**
 * The handler of `POST RELAY_PATH`.
 *
 * @param {object} deps
 * @param {() => import("../../tenant/tenant.mjs").Tenant} deps.tenant read at each call.
 * @param {{ open: Function }} deps.jobs this service's `createPersonJobs`.
 * @param {() => string | null} deps.key the relay's key, or null where research on code is not on.
 * @param {(tenantId: string) => string | null} [deps.identityKey]
 */
export function createModelRelay({ tenant: tenantNow, jobs, key, identityKey = readServiceIdentityKey, now = Date.now, log = () => {} }) {
  /** `userId` -> `{ running, spent: [{ at, usd }] }`, in memory: a restart forgets an hour of it. */
  const people = new Map();
  const of = (userId) => {
    const held = people.get(userId) ?? { running: 0, spent: [] };
    held.spent = held.spent.filter((each) => now() - each.at < HOUR_MS);
    people.set(userId, held);
    return held;
  };

  relay.erasePerson = (userId) => people.delete(userId);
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
    const who = verifyIdentity(req.headers[IDENTITY_HEADER], identityKey(tenant.id), { aud: "code-read" });
    if (!who.ok || !who.identity.project) return send(401, { message: "the call names no person in a project" });
    const call = plainCall(await readBody(req));
    if (!call) return send(400, { message: "not a model call" });

    const { userId, email, voice, project } = who.identity;
    const { readers, usd } = tenant.codeReader.research;
    const mine = of(userId);
    if (mine.running >= RELAY_LIMITS.atOnce) return send(429, { message: "too many research calls of yours at once" });
    if (mine.spent.reduce((sum, each) => sum + each.usd, 0) >= readers * usd * RELAY_LIMITS.runsAnHour) {
      return send(429, { message: "your research has spent what an hour allows: try again later" });
    }
    mine.running += 1;
    try {
      const session = await jobs.open({ job: "research", person: { userId, email }, voice, projectId: project });
      if (stop.signal.aborted) return;
      const out = await session.call({ ...call, signal: stop.signal });
      mine.spent.push({ at: now(), usd: out.costUsd ?? unpricedUsd(out.usage) });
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
      mine.running -= 1;
    }
  }
}
