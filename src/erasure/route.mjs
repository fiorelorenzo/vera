// The one door every service erases a person through: `POST /erase`, on the service's own loopback address. It takes no body and no
// bearer. Who is erased is the person named by the signed identity (`x-vera-identity`, audience `erasure`), which only the head signs, with a function no
// MCP header placeholder, tool or model can reach (`apps/librechat/api/server/services/tenantIdentity.js`).
//
// The answer is `{ results: { <store>: { state: "done" | "nothing" | "failed", count?, passedOn?, detail? } } }`, one entry per store of the registry
// (`registry.mjs`) this service erases. Asking again is always safe: what is gone is "nothing".
import { IDENTITY_HEADER, verifyIdentity } from "../secrets/identity.mjs";
import { readServiceIdentityKey } from "../secrets/identity-service.mjs";
import { normalizeEmail, ownerEmail } from "../tenant/capabilities.mjs";
import { opaqueIdOf } from "./forget.mjs";

export const ERASE_PATH = "/erase";
export const ERASURE_AUDIENCE = "erasure";
/** The head's account ids, which is all a person is ever erased by. */
export const ACCOUNT_ID = /^[0-9a-f]{24}$/;

/** What a store answers: `done` when something was erased or passed on, else `nothing`. */
export const outcome = (count, passedOn = 0) => ({ state: count + passedOn > 0 ? "done" : "nothing", ...(count > 0 ? { count } : {}), ...(passedOn > 0 ? { passedOn } : {}) });
export const failed = (detail) => ({ state: "failed", detail: String(detail).slice(0, 200) });

/**
 * The person a request asks to erase, or why nobody is.
 * @returns {{ ok: true, person: { userId: string, email: string, opaque: string } } | { ok: false, status: number, reason: string }}
 */
export function erasurePerson(headers, { tenant, key, now }) {
  const checked = verifyIdentity(headers?.[IDENTITY_HEADER], key, { aud: ERASURE_AUDIENCE, ...(now ? { now } : {}) });
  if (!checked.ok) return { ok: false, status: 401, reason: checked.reason };
  const { userId, email } = checked.identity;
  if (!ACCOUNT_ID.test(userId)) return { ok: false, status: 400, reason: "not an account id" };
  // Without the tenant file nobody knows who the owner is, and the owner is never erased.
  if (!tenant) return { ok: false, status: 503, reason: "the configuration does not load" };
  if (userId === tenant.access?.ownerUserId || email === normalizeEmail(ownerEmail(tenant))) return { ok: false, status: 403, reason: "the installation's owner is not erased" };
  return { ok: true, person: { userId, email, opaque: opaqueIdOf(userId, key) } };
}

/**
 * `(req, res) => Promise<boolean>`: true when the request was the erasure's and has been answered.
 * @param {{ tenant: () => object | null, tenantId?: string, erase: (person: { userId: string, email: string, opaque: string }) => Promise<object>, log?: (line: object) => void, now?: () => number, key?: () => string | null }} options
 */
export function createErasureRoute({ tenant, tenantId, erase, log = () => {}, now, key }) {
  // One erasure at a time in a service: two runs over the same files would each work from what the other was changing.
  let tail = Promise.resolve();
  return async function erasureRoute(req, res) {
    if (req.url !== ERASE_PATH) return false;
    req.resume();
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST") {
      send(405, { error: "only POST" });
      return true;
    }
    const current = tenant();
    const checked = erasurePerson(req.headers, { tenant: current, key: key ? key() : readServiceIdentityKey(tenantId ?? current?.id), now: now?.() });
    if (!checked.ok) {
      send(checked.status, { error: checked.reason });
      return true;
    }
    const run = tail.then(() => erase(checked.person));
    tail = run.catch(() => {});
    try {
      send(200, { results: await run });
    } catch (error) {
      log({ level: "error", msg: "erasure failed", person: checked.person.opaque, error: String(error?.message ?? error).slice(0, 300) });
      send(500, { error: "erasure failed" });
    }
    return true;
  };
}
