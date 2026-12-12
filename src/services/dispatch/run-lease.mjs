// LOR-1149: a run's leases, in one place. A coding agent in its container asks its own channel (`/worker/<id>/...`, `server.mjs`) for a lease on a key and reads it, and this file is where
// that request meets the secrets broker (`src/services/secrets-broker`), the only holder of the value.
//
//   the credential  the run's own key (`run-key.mjs`, `Authorization: Bearer <key>`), which names one run: a wrong key, an unknown run and the key of an earlier run of the same
//                   assignment all answer the same 401. The broker never sees the key: dispatch checks it, then asks the broker AS that run (`{ kind: "run", run, runId, person }`), and the
//                   lease it gets is bound to that run instance and person.
//   the end         a run that is not live gets no lease and cannot read one it holds (410), whatever the broker says; and when a run ends dispatch ends every lease the run holds
//                   (`endRun`). A lease also ends by its own clock, so a run that died without a word loses it within the lease's few minutes.
//   the egress key  the run's egress proxy (LOR-1170) asks the same routes with a key of its own (`egressKeyFor`), and then the broker is told `via: "egress"`: it may lease the keys that say `inject`, for one of their
//                   hosts, and no others; the run's own key may not lease those. Either key opens only these lease routes: the other routes of the channel check the run's key alone.
//   the person      the person the run works for: the record's stamp, else the owner. Never a value the agent sends.
//   the ask         a key whose grant asks first (LOR-1151) is not lent until the person says yes. The broker answers 409 `approval_required`; this file opens a GATE on the run (the task panel's own
//                   question, options to tap: allow once, allow for 30 days on this host or repository, deny) and answers the agent 202 `{ ask }`, which it asks again with until the gate is answered.
//                   A yes is recorded in the broker as the person's (once, or standing for this key and scope), then the lease is made as for any other key. The scope is what the approval is for: the host
//                   the agent names (`host`), else the run's repository, which comes from the run's record and never from the agent.
import { BrokerError } from "../../secrets/broker-client.mjs";
import { ownerEmail, normalizeEmail } from "../../tenant/capabilities.mjs";
import { emailOfUser } from "./run-artifacts.mjs";
import { egressKeyFor, egressKeyMatches, runKeyFor, runKeyMatches } from "./run-key.mjs";

/** The options of a lease's gate: the labels are what the person taps and what is read back, so the match is exact. */
export const ASK_OPTIONS = Object.freeze({ once: "Allow once", standing: "Allow for 30 days", deny: "Deny" });

const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,189}$/;
const SCOPE_WORDS = (scope) => (scope.startsWith("host:") ? `the host ${scope.slice(5)}` : `the repository ${scope.slice(5)}`);

/** A run is live while its agent can still ask: the states `isLive` of the reservation counts. */
const LIVE = new Set(["starting", "running"]);

/** What a request of a run's channel for a lease looks like: `{ action, id? }` or null. `action` is `grants`, `issue`, `use` or `release`. */
export function leaseRoute(method, path) {
  const match = /^\/worker\/([A-Za-z0-9._-]{1,64})\/(?:(secrets)|leases(?:\/(ls_[0-9a-f]{24})\/(value|release))?)$/.exec(String(path ?? ""));
  if (!match) return null;
  const [, identifier, secrets, id, verb] = match;
  if (secrets) return method === "GET" ? { identifier, action: "grants" } : { identifier, method: "bad" };
  if (!id) return method === "POST" ? { identifier, action: "issue" } : { identifier, method: "bad" };
  return method === "POST" ? { identifier, action: verb === "value" ? "use" : "release", id } : { identifier, method: "bad" };
}

/**
 * @param {{ broker: ReturnType<typeof import("../../secrets/broker-client.mjs").createBrokerClient>, tenant: () => object, bearer: () => string, readRun: (identifier: string) => any, gates?: { open: (args: { runId: string, question: string, options: string[], userId: string | null, form: { lease: { secret: string, scope: string | null, asker: string } } }) => Promise<string>, read: (gateId: string) => Promise<{ status: string, resolution: string | null } | null>, close: (identifier: string, gateId: string, resolution: string, by: string) => Promise<void> } | null }} deps `gates` is the run's question store (a gate opens in the person's task panel); without it a key that asks first is refused.
 */
export function createRunLeases({ broker, tenant, bearer, readRun, gates = null }) {
  const personOf = (record) => normalizeEmail(record.userEmail ?? record.email ?? (record.userId ? emailOfUser(tenant(), record.userId) : ownerEmail(tenant()))) || null;
  const callerOf = (record, person, via) => ({ kind: "run", run: record.identifier, runId: record.runId, person, ...(via ? { via } : {}) });
  const said = (status, body) => ({ status, body });
  /** The gates this process opened for a lease, by gate id, and by what they ask (a second request for the same key and scope is the same question). */
  const asks = new Map();
  const askKey = (record, secret, scope, via) => `${record.identifier}\0${record.runId}\0${secret}\0${scope ?? ""}\0${via ?? ""}`;
  /** What a lease is for: the host the agent names, else the run's repository (from the run's own record). */
  function scopeFor(record, body) {
    if (body?.host !== undefined) return typeof body.host === "string" && HOST_NAME.test(body.host) ? `host:${body.host.toLowerCase()}` : false;
    return typeof record.repoName === "string" && record.repoName !== "" ? `repo:${record.repoName}` : null;
  }
  const forget = (gateId) => {
    const ask = asks.get(gateId);
    if (ask) asks.delete(gateId);
    return ask;
  };

  /** The gate of a key that asks first: opened once per key and scope, then read until the person answers. `{ status, body }` for the agent. */
  async function ask(record, caller, person, { secret, scope, ttlSec, askId }) {
    const via = caller.via;
    if (!gates) return said(409, { error: "this key asks the person first, and this run has no way to ask", code: "approval_required" });
    const key = askKey(record, secret, scope, via);
    // The id the agent holds names a question this process opened for this key and scope; any other (after a restart of dispatch, say) is a new question.
    let gateId = askId !== undefined && asks.get(askId)?.key === key ? askId : [...asks].find(([, known]) => known.key === key)?.[0];
    if (gateId === undefined) {
      const options = scope === null ? [ASK_OPTIONS.once, ASK_OPTIONS.deny] : [ASK_OPTIONS.once, ASK_OPTIONS.standing, ASK_OPTIONS.deny];
      const question = via === "egress" ? `The run's egress proxy asks to add the key "${secret}" to the run's requests${scope ? ` for ${SCOPE_WORDS(scope)}` : ""}; the run never holds it. Allow it?` : `The run asks to use the key "${secret}"${scope ? ` for ${SCOPE_WORDS(scope)}` : ""}. Allow it?`;
      gateId = await gates.open({ runId: record.identifier, question, options, userId: record.userId ?? null, form: { lease: { secret, scope, asker: record.identifier } } });
      asks.set(gateId, { key, identifier: record.identifier });
    }
    const gate = await gates.read(gateId);
    if (gate === null) {
      forget(gateId);
      return said(410, { error: "the question about this key is gone", code: "declined" });
    }
    if (gate.status === "pending") return said(202, { ask: gateId, state: "waiting" });
    forget(gateId);
    const answer = String(gate.resolution ?? "");
    const kind = answer === ASK_OPTIONS.once ? "once" : answer === ASK_OPTIONS.standing && scope !== null ? "standing" : null;
    await gates.close(record.identifier, gateId, answer, "person").catch(() => {});
    if (kind === null) return said(403, { error: "the person did not allow it", code: "declined" });
    await broker.approve({ person, caller, secret, kind, ...(scope === null ? {} : { scope }) }, { label: "task panel", email: person });
    return said(201, await broker.issue(caller, { secret, ...(ttlSec === undefined ? {} : { ttlSec }), ...(scope === null ? {} : { scope }) }));
  }

  return {
    /**
     * The answer of one request of a run's channel: `{ status, body }`. `body` is the agent's own JSON (`{ secret, ttlSec }` to issue), only read for `issue`.
     * @param {string} identifier @param {string} presentedKey @param {"grants"|"issue"|"use"|"release"} action @param {{ id?: string, body?: object }} [what]
     */
    async handle(identifier, presentedKey, action, { id, body } = {}) {
      const record = readRun(identifier);
      const via = !record ? null : runKeyMatches(bearer(), record, presentedKey) ? "" : egressKeyMatches(bearer(), record, presentedKey) ? "egress" : null;
      if (via === null) return said(401, { error: "unauthorized" });
      if (!LIVE.has(record.state)) return said(410, { error: "this assignment has ended: it is given no more leases" });
      const person = personOf(record);
      if (person === null) return said(403, { error: "this assignment's person is not known, so it holds no leases" });
      const caller = callerOf(record, person, via);
      try {
        if (action === "grants") return said(200, await broker.grants(caller));
        if (action === "issue") {
          const scope = scopeFor(record, body);
          if (scope === false) return said(400, { error: "host is a host name", code: "invalid" });
          const asked = { secret: body?.secret, ...(body?.ttlSec === undefined ? {} : { ttlSec: body.ttlSec }), ...(scope === null ? {} : { scope }) };
          try {
            // An answer already given is read first: a lease is made on it, not on a second try of the broker.
            if (typeof body?.ask === "string") return await ask(record, caller, person, { secret: asked.secret, scope, ttlSec: asked.ttlSec, askId: body.ask });
            return said(201, await broker.issue(caller, asked));
          } catch (err) {
            if (!(err instanceof BrokerError) || err.code !== "approval_required" || typeof body?.ask === "string") throw err;
            return await ask(record, caller, person, { secret: asked.secret, scope, ttlSec: asked.ttlSec });
          }
        }
        if (action === "use") return said(200, await broker.use(caller, id));
        return said(200, await broker.release(caller, id));
      } catch (err) {
        if (!(err instanceof BrokerError)) throw err;
        return said(err.status === 503 ? 502 : err.status, { error: err.message, code: err.code });
      }
    },

    /**
     * What a run that is not on a covered repository is given so that it can lease keys (LOR-1152): its channel's address and its own key, never a value. `vera-lease` in the worker
     * image asks the channel with them. A run on a covered repository is given the same two with its GitHub host (`run-github.mjs`, `runStart`).
     */
    handleFor(record, { channel }) {
      return { channel, key: runKeyFor(bearer(), record), egressKey: egressKeyFor(bearer(), record) };
    },

    /** The run ended (or failed to start, or was reaped): every lease it holds ends. Never throws: a broker that does not answer leaves the leases to their own clock and to `handle`, which refuses a run that is not live. */
    async endRun(identifier) {
      // A question about a key that the run can no longer use is closed, so it does not stay answerable on the person's panel.
      for (const [gateId, known] of [...asks]) {
        if (known.identifier !== identifier) continue;
        asks.delete(gateId);
        await gates?.close(identifier, gateId, "expired: the run ended", "expired").catch(() => {});
      }
      try {
        return (await broker.revoke({ run: identifier }, { label: "run ended" })).revoked;
      } catch {
        return 0;
      }
    },
  };
}
