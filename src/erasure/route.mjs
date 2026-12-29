// The one door every service erases a person through, on the service's own loopback address. It takes no body and no bearer. Who is erased is the person
// named by the signed identity (`x-vera-identity`, audience `erasure`), which only the head signs, with a function no MCP header placeholder, tool or
// model can reach (`apps/librechat/api/server/services/tenantIdentity.js`). Somebody outside the installation is erased and exported like anybody: these are
// doors that take their identity, whose address is matched against no roster.
//
//   POST /erase        erases them: `{ results: { <store>: { state: "done" | "nothing" | "failed" | "kept", count?, passedOn?, detail? } } }`, one entry per
//                      store of the registry (`registry.mjs`) this service erases. A store says done only after the service asked it again what it
//                      still holds of them and got nothing back.
//   POST /erase/access-ended   their access has ended and nothing is erased: what of theirs is running stops (the workspace service's open desktops; only a service that
//                      has such a thing answers it).
//   DELETE /erase      takes an erasure back, before anything was erased: the service's background passes work for them again.
//   POST /erase/done   the whole erasure is over: whatever the service held against their address while it ran is dropped.
//
// Asking again is always safe: what is gone is "nothing".
//
// The same door gives a person their own data, with an identity of its own audience (`export`), which only the head signs too:
//
//   POST /export       their part of this service, as the stream of `bundle.mjs`; it ends with `{ <store>: { state: "done" | "nothing" | "failed" } }`, one
//                      entry per store this service gives. The installation's owner is given theirs like anybody.
import { IDENTITY_HEADER, verifyIdentity } from "../secrets/identity.mjs";
import { readDerivationKey, readServiceIdentityKey } from "../secrets/identity-service.mjs";
import { addressSlots } from "../tenant/address-slots.mjs";
import { normalizeEmail, ownerEmail } from "../tenant/capabilities.mjs";
import { opaqueIdOf } from "./forget.mjs";
import { BUNDLE_TYPE, createBundle } from "./bundle.mjs";

export const ERASE_PATH = "/erase";
export const ERASE_DONE_PATH = `${ERASE_PATH}/done`;
export const ACCESS_ENDED_PATH = `${ERASE_PATH}/access-ended`;
export const ERASURE_AUDIENCE = "erasure";
export const EXPORT_PATH = "/export";
export const EXPORT_AUDIENCE = "export";
/** How many bytes of files the head still takes for this export. */
export const EXPORT_BUDGET_HEADER = "x-vera-export-budget";
/** Where an answer that was lost stood, as the service said it (`{"at": ...}`): base64url JSON. */
export const EXPORT_RESUME_HEADER = "x-vera-export-resume";
/** Set where the whole installation is exported: the service gives what is the team's rather than a person's (`teamExporters`). */
export const EXPORT_TEAM_HEADER = "x-vera-export-team";
/** The head's account ids, which is all a person is ever erased by. */
export const ACCOUNT_ID = /^[0-9a-f]{24}$/;

/** What a store answers: `done` when something was erased or passed on, else `nothing`. */
export const outcome = (count, passedOn = 0) => ({ state: count + passedOn > 0 ? "done" : "nothing", ...(count > 0 ? { count } : {}), ...(passedOn > 0 ? { passedOn } : {}) });
/** `count` is what was erased before it failed: an erasure that erased anything can no longer be taken back. */
export const failed = (detail, count = 0) => ({ state: "failed", detail: String(detail).slice(0, 200), ...(count > 0 ? { count } : {}) });
export const kept = (detail, count = 0) => ({ state: "kept", detail, ...(count > 0 ? { count } : {}) });

/**
 * The addresses of somebody outside the installation that the tenant file names (a role, a voice, a connector, a key, a push route): what the file keys to them is the
 * installation's, whoever signed in with it. Their records (work, audit, history) are still matched by them; what the file keys is not (`asFiled`). Nothing for a member.
 */
function namedByFile(tenant, { outside, addresses }) {
  if (!outside) return {};
  const slots = new Set(addressSlots(tenant).map((slot) => slot.email));
  const named = addresses.filter((address) => slots.has(normalizeEmail(address)));
  return named.length > 0 ? { named } : {};
}

/** `person` as a store of the tenant file, or of what the file's entries own, may match them: without the addresses the file names. */
export function asFiled(person) {
  if (!person.named) return person;
  return {
    ...person,
    email: person.named.includes(person.email) ? `${person.userId}@outside.invalid` : person.email,
    addresses: person.addresses.filter((address) => !person.named.includes(address)),
  };
}

/**
 * The person a request asks to erase, or why nobody is.
 * @returns {{ ok: true, person: { userId: string, email: string, addresses: string[], opaque: string } } | { ok: false, status: number, reason: string }}
 *   `addresses` are the ones the head says are theirs alone: no other account holds one or held it. A store matches an address only when it is here.
 *   `secret` derives `opaque`; a service without it keeps no record of anybody, and names nobody in its log either.
 */
export function erasurePerson(headers, { tenant, key, secret, now }) {
  const checked = verifyIdentity(headers?.[IDENTITY_HEADER], key, { aud: ERASURE_AUDIENCE, outsiders: true, ...(now ? { now } : {}) });
  if (!checked.ok) return { ok: false, status: 401, reason: checked.reason };
  const { userId, outside, email = checked.identity.address, addresses = [email] } = checked.identity;
  if (!ACCOUNT_ID.test(userId)) return { ok: false, status: 400, reason: "not an account id" };
  // Without the tenant file nobody knows who the owner is, and the owner is never erased.
  if (!tenant) return { ok: false, status: 503, reason: "the configuration does not load" };
  if (userId === tenant.access?.ownerUserId || email === normalizeEmail(ownerEmail(tenant))) return { ok: false, status: 403, reason: "the installation's owner is not erased" };
  return { ok: true, person: { userId, email, addresses, ...(outside ? { outside } : {}), ...namedByFile(tenant, { outside, addresses }), opaque: secret ? opaqueIdOf(userId, secret) : "erased-unnamed" } };
}

/**
 * The person a request asks to be given their data, or why nobody is.
 * @returns {{ ok: true, person: { userId: string, email: string, addresses: string[] } } | { ok: false, status: number, reason: string }}
 */
export function exportPerson(headers, { tenant, key, now }) {
  const checked = verifyIdentity(headers?.[IDENTITY_HEADER], key, { aud: EXPORT_AUDIENCE, outsiders: true, ...(now ? { now } : {}) });
  if (!checked.ok) return { ok: false, status: 401, reason: checked.reason };
  const { userId, outside, email = checked.identity.address, addresses = [email] } = checked.identity;
  if (!ACCOUNT_ID.test(userId)) return { ok: false, status: 400, reason: "not an account id" };
  // Without the tenant file the services cannot tell whose a record is.
  if (!tenant) return { ok: false, status: 503, reason: "the configuration does not load" };
  return { ok: true, person: { userId, email, addresses, ...(outside ? { outside } : {}), ...namedByFile(tenant, { outside, addresses }) } };
}

const resumeFrom = (header) => {
  try {
    return header ? JSON.parse(Buffer.from(String(header), "base64url").toString("utf8")) : null;
  } catch {
    return null;
  }
};

/** Writes each store's part into `res`; one that throws is reported failed, and the head asks the service again, which goes on from where the answer stood. */
async function give(res, exporters, person, { budget, resume, log }) {
  res.writeHead(200, { "content-type": BUNDLE_TYPE, "cache-control": "no-store" });
  const bundle = createBundle(res, { budget });
  const results = { ...resume?.done };
  // Once a store failed nothing after it is marked: asked again, the head drops what came since and the failed one is written from where it stood.
  let sound = true;
  for (const [store, run] of Object.entries(exporters)) {
    if (results[store]) continue;
    await bundle.say(store);
    const here = resume?.store === store ? resume : {};
    const part = bundle.part({
      from: here.from,
      count: here.count,
      mark: async (from, count) => {
        if (sound) await bundle.at({ done: results, store, from, count });
      },
    });
    try {
      await run(person, part);
      results[store] = outcome(part.count);
      if (sound) await bundle.at({ done: results });
    } catch (error) {
      sound = false;
      if (bundle.broken()) throw error;
      log({ level: "error", msg: "export failed", store, error: String(error?.message ?? error).slice(0, 300) });
      results[store] = failed(error?.message ?? error);
    }
  }
  await bundle.end(results);
  res.end();
}

/** Each store that says done or nothing, against what the service still finds of them: anything left, or no answer, is a failure. */
export async function verified(results, remaining, person) {
  let left;
  let problem = null;
  try {
    left = await remaining(person);
  } catch (error) {
    left = {};
    problem = `not_verified: ${String(error?.message ?? error)}`;
  }
  return Object.fromEntries(
    Object.entries(results).map(([id, answer]) => {
      if (answer.state !== "done" && answer.state !== "nothing") return [id, answer];
      if (!Number.isInteger(left[id])) return [id, failed(problem ?? "not_verified", answer.count)];
      return [id, left[id] > 0 ? failed("remaining", answer.count) : answer];
    }),
  );
}

/**
 * `(req, res) => Promise<boolean>`: true when the request was the erasure's and has been answered.
 * @param {{
 *   tenant: () => object | null, tenantId?: string,
 *   erase: (person: object) => Promise<object>,
 *   remaining: (person: object) => Promise<Record<string, number>> | Record<string, number>,
 *   erased?: { add: (userId: string) => void, remove: (userId: string) => void },
 *   cancel?: (person: object) => unknown, done?: (person: object) => unknown, ended?: (person: object) => unknown,
 *   log?: (line: object) => void, now?: () => number, key?: () => object | null, secret?: () => string | null,
 *   exporters?: Record<string, (person: object, part: object) => Promise<void>>,
 * }} options `erased` is the service's set of erased accounts (`erased.mjs`), for a service with background passes; `ended` for one that has something of a person running; `exporters` writes the
 *   service's part of a person's export, by store (`export.mjs`), `teamExporters` what is the team's in an installation's export
 */
export function createErasureRoute({ tenant, tenantId, erase, remaining, erased, cancel, done, ended, exporters, teamExporters, log = () => {}, now, key, secret }) {
  // One erasure at a time in a service: two runs over the same files would each work from what the other was changing.
  let tail = Promise.resolve();
  const queued = (fn) => {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  };
  const steps = {
    [`POST ${ERASE_PATH}`]: async (person) => {
      // First, so a pass that is running now finds it before it writes.
      erased?.add(person.userId);
      return { results: await verified(await erase(person), remaining, person) };
    },
    [`DELETE ${ERASE_PATH}`]: async (person) => {
      await cancel?.(person);
      erased?.remove(person.userId);
      return { ok: true };
    },
    [`POST ${ERASE_DONE_PATH}`]: async (person) => {
      await done?.(person);
      return { ok: true };
    },
    ...(ended
      ? {
          [`POST ${ACCESS_ENDED_PATH}`]: async (person) => {
            await ended(person);
            return { ok: true };
          },
        }
      : {}),
  };
  const paths = [ERASE_PATH, ERASE_DONE_PATH, ...(ended ? [ACCESS_ENDED_PATH] : [])];

  return async function erasureRoute(req, res) {
    const exporting = req.url === EXPORT_PATH && Boolean(exporters);
    if (!paths.includes(req.url) && !exporting) return false;
    req.resume();
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    if (exporting) {
      if (req.method !== "POST") {
        send(405, { error: "not this method" });
        return true;
      }
      const current = tenant();
      const asked = exportPerson(req.headers, { tenant: current, key: key ? key() : readServiceIdentityKey(current?.id ?? tenantId), now: now?.() });
      if (!asked.ok) {
        send(asked.status, { error: asked.reason });
        return true;
      }
      const budget = Number(req.headers[EXPORT_BUDGET_HEADER] ?? Infinity);
      try {
        await give(res, req.headers[EXPORT_TEAM_HEADER] ? (teamExporters ?? {}) : exporters, asked.person, { budget: budget >= 0 ? budget : Infinity, resume: resumeFrom(req.headers[EXPORT_RESUME_HEADER]), log });
      } catch (error) {
        log({ level: "error", msg: "export cut", error: String(error?.message ?? error).slice(0, 300) });
        res.destroy();
      }
      return true;
    }
    const step = steps[`${req.method} ${req.url}`];
    if (!step) {
      send(405, { error: "not this method" });
      return true;
    }
    const current = tenant();
    const id = current?.id ?? tenantId;
    const checked = erasurePerson(req.headers, { tenant: current, key: key ? key() : readServiceIdentityKey(id), secret: secret ? secret() : readDerivationKey(id), now: now?.() });
    if (!checked.ok) {
      send(checked.status, { error: checked.reason });
      return true;
    }
    try {
      send(200, await queued(() => step(checked.person)));
    } catch (error) {
      log({ level: "error", msg: "erasure failed", person: checked.person.opaque, error: String(error?.message ?? error).slice(0, 300) });
      send(500, { error: "erasure failed" });
    }
    return true;
  };
}
