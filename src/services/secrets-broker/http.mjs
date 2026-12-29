// The secrets broker's HTTP surface, on loopback. Two kinds of caller reach it, each with the credential that is its own:
//
//   the services      Settings (for a paired machine, whose key the head's relay checked) presents the broker's service key
//                     (`src/secrets/broker-key.mjs`) and say WHO is asking in `caller`. They may ask for anything the grants allow that caller.
//   the sandbox egress service   presents its own narrow key (`sandbox-egress.key`): grants, a lease and a lease's value, for the one caller `{ kind: "job", via: "egress" }` and for no other route or caller. The
//                     service key may not name that caller, so Settings and dispatch cannot speak for a person's sandbox.
//   the workspace service   presents its own narrower key (`sandbox-jobs.key`): it mints a sandbox job's token and ends it (`/v1/job-tokens`, for job ids `ws-<12 hex>` only), and does nothing else. It never leases
//                     or reads, and the tokens it mints open nothing for it.
//   a sandbox job     holds a token (`jt_...`, from `POST /v1/job-tokens`) that names the job, its person and the keys it may ask for, and it says nothing about who it is. The token is no credential
//                     of its own: it is honoured only when the sandbox egress service's relay (`src/services/sandbox-egress/lease-relay.mjs`) presents it, with the egress key, in `x-vera-job-token`
//                     and the person who owns the socket it came in on in `x-vera-person`; a token of another person, or presented alone, is a 401.
//
//   an asking service   presents the key that is its own (`<state>/ask/<service>.key`): the credentials it uses, one at each ask (`asked.mjs`), and no other route.
//
//   GET    /health                          liveness, no auth
//   POST   /v1/credentials                  { name } (an asking service only) the value of a credential that is the service's: { name, value }
//   GET    /v1/credentials                  (an asking service only) whether each of its names can be given, never a value
//   POST   /v1/grants                       { caller } the keys the caller may lease: [{ name, type, note, path }], never a value
//   POST   /v1/leases                       { caller, secret, ttlSec?, reveal?, scope? } a lease (201): { lease }; with `reveal`, also { name, type, path, value }. A key whose grant asks first is a 409 `approval_required` until
//                                           an approval exists for it (`scope`, `host:<name>` or `repo:<owner/name>`, is what a standing approval is for)
//   POST   /v1/leases/<id>/value            { caller } the value, while the lease lives and the grant holds
//   POST   /v1/leases/<id>/release          { caller } the holder gives it back (a job too)
//   POST   /v1/leases/revoke                { id | machine | person | job | secret, by? } ends every live lease that matches (service only): { revoked }
//   GET    /v1/leases?state=&machine=&person=&job=&secret=   the leases, never a value (service only)
//   POST   /v1/approvals                    { person, secret, kind: once|standing, scope?, caller? (once), by? } a person's yes to a lease (201, service only): { approval }
//   GET    /v1/approvals?state=&person=&secret=&kind=   the approvals, never a value (service only)
//   POST   /v1/approvals/<id>/withdraw      { by? } takes an approval back and ends the leases lent under it (service only)
//   GET    /v1/access?secret=&person=&since=&limit=   who held which key and when, from the audit chain, (service only)
//   POST   /v1/job-tokens                   { person, job, secrets, ttlSec? } a job's token, once (service key or the workspace service's key, 201)
//   POST   /v1/job-tokens/<job>/revoke      ends the job's token and its leases (service key or the workspace service's key)
//   POST   /v1/job-tokens/revoke            { prefix, except? } ends every live token whose job id starts with prefix, bar those of `except` (the workspace service: prefix `ws-`)
//
// A body is JSON of at most 64 KB; a response is never cached and the request log holds the method, the path and the status, never a body.
import { createServer as createHttpServer } from "node:http";
import { brokerKeyMatches } from "../../secrets/broker-key.mjs";
import { BrokerError } from "../../secrets/broker-client.mjs";

const MAX_BODY = 64 * 1024;

async function readJson(req) {
  if (req.method === "GET") return {};
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new BrokerError(413, "too_large", "the request is too large");
    chunks.push(chunk);
  }
  if (size === 0) return {};
  if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) throw new BrokerError(415, "unsupported", "send application/json");
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
    return body;
  } catch {
    throw new BrokerError(400, "invalid", "the body is not a JSON object");
  }
}

const LEASE = /^[a-z0-9_]{1,40}$/;
const APPROVAL = /^ap_[0-9a-f]{24}$/;
const JOB = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The job ids the workspace service mints: `ws-` and the 12 hex digits of its run. */
const WORKSPACE_JOB = /^ws-[0-9a-f]{12}$/;

/**
 * @param {{ broker: ReturnType<typeof import("./leases.mjs").createBroker>, key: () => string, egressKey?: () => string, jobsKey?: () => string,
 *   asked?: ReturnType<typeof import("./asked.mjs").createAskedCredentials>, askKeys?: () => [string, string][], log?: (line: object) => void }} options The keys are
 *   read at each call: the files may be made after the broker starts, and one made again is the one that counts.
 */
export function createBrokerServer({ broker, key, egressKey = () => "", jobsKey = () => "", asked, askKeys = () => [], log = () => {} }) {
  return createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    let status = 500;
    const send = (code, body) => {
      status = code;
      const text = JSON.stringify(body);
      res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    try {
      if (req.method === "GET" && url.pathname === "/health") return send(200, { ok: true });
      const auth = String(req.headers.authorization ?? "");
      const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      // An asking service's key opens its own credentials and nothing else; no other key opens them.
      if (url.pathname === "/v1/credentials") {
        const asker = askKeys().find(([, own]) => brokerKeyMatches(bearer, own))?.[0];
        if (!asked || !asker) {
          asked?.refuseKey();
          return send(401, { code: "unauthorized", message: "unauthorized" });
        }
        if (req.method === "GET") return send(200, await asked.check(asker));
        if (req.method === "POST") return send(200, await asked.ask(asker, (await readJson(req)).name));
        return send(404, { code: "not_found", message: "not found" });
      }
      const service = brokerKeyMatches(bearer, key());
      const egress = !service && brokerKeyMatches(bearer, egressKey());
      const minter = !service && !egress && brokerKeyMatches(bearer, jobsKey());
      // A job's token is not a credential of its own: it is redeemed only by the sandbox egress service's relay, which presents its own key, the token, and the person who owns the socket the token came in on.
      // A token alone (a bearer of `jt_...`) is a 401 wherever it comes from, so whoever mints one (the workspace service) cannot use it, and a token from another person's socket is refused.
      const presented = egress ? req.headers["x-vera-job-token"] : undefined;
      const job = presented === undefined ? null : broker.jobCaller(String(presented), req.headers["x-vera-person"]);
      if ((!service && !egress && !minter) || (presented !== undefined && job === null)) return send(401, { code: "unauthorized", message: "unauthorized" });
      const sandbox = egress && job === null;
      const seg = url.pathname.split("/").filter(Boolean);
      if (seg[0] !== "v1") return send(404, { code: "not_found", message: "not found" });
      // The workspace service's key mints and ends job tokens and is refused everything else, before a body is read for it.
      if (minter && seg[1] !== "job-tokens") throw new BrokerError(403, "forbidden", "the workspace service's key mints and ends a sandbox job's token and does nothing else");
      const body = await readJson(req);
      // A job names no caller: who it is comes from its token, whatever the body says.
      const caller = job ?? body.caller;
      const options = { allowJob: job !== null };
      // The caller of a person's sandbox is the egress service's to name, with its own key, and nobody else's; and that key names that caller and no other.
      const asksAsSandbox = caller?.kind === "job" && caller?.via === "egress";
      if (service && asksAsSandbox) throw new BrokerError(403, "forbidden", "only the sandbox egress service's own key names a person's sandbox");
      if (sandbox && !asksAsSandbox) throw new BrokerError(403, "forbidden", "the sandbox egress key names a person's sandbox and no other caller");
      const only = (what) => {
        if (job !== null) throw new BrokerError(403, "forbidden", `a job's token does not ${what}`);
        if (sandbox) throw new BrokerError(403, "forbidden", `the sandbox egress key does not ${what}`);
        if (minter) throw new BrokerError(403, "forbidden", `the workspace service's key does not ${what}`);
      };

      if (req.method === "POST" && seg[1] === "grants" && seg.length === 2) return send(200, await broker.grants(caller, options));
      if (seg[1] === "leases") {
        if (req.method === "GET" && seg.length === 2) {
          only("list leases");
          const { state, ...filter } = Object.fromEntries(url.searchParams);
          return send(200, await broker.list({ ...(state ? { state } : {}), ...filter }));
        }
        if (req.method === "POST" && seg.length === 2) {
          const issued = await broker.issue(caller, { secret: body.secret, ttlSec: body.ttlSec, reveal: body.reveal === true, scope: body.scope, ...options });
          return send(201, issued);
        }
        if (req.method === "POST" && seg.length === 3 && seg[2] === "revoke") {
          only("revoke leases");
          const { by, ...filter } = body;
          return send(200, await broker.revoke(filter, { label: "service", ...(by && typeof by === "object" ? { label: by.label, email: by.email } : {}) }));
        }
        if (req.method === "POST" && seg.length === 4 && LEASE.test(seg[2])) {
          if (seg[3] === "value") return send(200, await broker.use(caller, seg[2], options));
          if (seg[3] === "release") {
            if (sandbox) only("give a lease back");
            return send(200, await broker.release(caller, seg[2], options));
          }
        }
      }
      if (seg[1] === "approvals") {
        only("record or list approvals");
        const by = body.by && typeof body.by === "object" ? { label: body.by.label, email: body.by.email } : {};
        if (req.method === "GET" && seg.length === 2) return send(200, await broker.approvals(Object.fromEntries(url.searchParams)));
        if (req.method === "POST" && seg.length === 2) {
          const { by: _by, ...asked } = body;
          return send(201, await broker.approve(asked, by));
        }
        if (req.method === "POST" && seg.length === 4 && seg[3] === "withdraw" && APPROVAL.test(seg[2])) return send(200, await broker.withdraw(seg[2], by));
      }
      if (seg[1] === "forget" && seg.length === 2 && req.method === "POST") {
        only("forget a person");
        return send(200, await broker.forget(body));
      }
      if (seg[1] === "access" && seg.length === 2 && req.method === "GET") {
        only("read the access record");
        const { limit, ...filter } = Object.fromEntries(url.searchParams);
        return send(200, await broker.access({ ...filter, ...(limit === undefined ? {} : { limit: Number(limit) }) }));
      }
      if (seg[1] === "job-tokens") {
        if (!service && !minter) only("mint or end job tokens");
        const by = body.by && typeof body.by === "object" ? { label: body.by.label, email: body.by.email } : {};
        // The workspace service names the jobs it starts `ws-<12 hex>` and may mint and end those only: it cannot end another caller's token, or write over its record.
        const ownJob = (id) => {
          if (minter && !WORKSPACE_JOB.test(String(id))) throw new BrokerError(403, "forbidden", "the workspace service's key mints and ends the tokens of its own runs (ws-<12 hex>) and no other");
        };
        if (req.method === "POST" && seg.length === 2) {
          ownJob(body.job);
          return send(201, await broker.mintJob(body, by));
        }
        if (req.method === "POST" && seg.length === 3 && seg[2] === "revoke") {
          if (minter && body.prefix !== "ws-") throw new BrokerError(403, "forbidden", "the workspace service's key ends the tokens of its own runs (prefix ws-) and no other");
          return send(200, await broker.revokeJobs(body, by));
        }
        if (req.method === "POST" && seg.length === 4 && seg[3] === "revoke" && JOB.test(seg[2])) {
          ownJob(seg[2]);
          return send(200, await broker.revokeJob(seg[2], by));
        }
      }
      return send(404, { code: "not_found", message: "not found" });
    } catch (err) {
      if (err instanceof BrokerError) return send(err.status, { code: err.code, message: err.message });
      log({ level: "error", msg: "broker request failed", error: String(err?.message ?? err).slice(0, 200) });
      return send(500, { code: "failed", message: "the broker could not answer" });
    } finally {
      log({ at: new Date().toISOString(), method: req.method, path: url.pathname, status });
    }
  });
}
