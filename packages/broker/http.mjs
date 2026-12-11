// LOR-1149: the secrets broker's HTTP surface, on loopback. Two kinds of caller reach it, each with the credential that is its own:
//
//   the services      Settings (for a paired machine, whose key the head's relay checked) and dispatch (for a run, whose own key it checked) present the broker's service key
//                     (`packages/core/broker-key.mjs`) and say WHO is asking in `caller`. They may ask for anything the grants allow that caller.
//   a sandbox job     presents its own token (`jt_...`, from `POST /v1/job-tokens`), which names the job, its person and the keys it may ask for; it can ask for those and nothing else, and
//                     says nothing about who it is.
//
//   GET    /health                          liveness, no auth
//   POST   /v1/grants                       { caller } the keys the caller may lease: [{ name, type, kind, note, path }], never a value
//   POST   /v1/leases                       { caller, secret, ttlSec?, reveal?, scope? } a lease (201): { lease }; with `reveal`, also { name, type, kind, path, value }. A key whose grant asks first is a 409 `approval_required` until
//                                           an approval exists for it (`scope`, `host:<name>` or `repo:<owner/name>`, is what a standing approval is for)
//   POST   /v1/leases/<id>/value            { caller } the value, while the lease lives and the grant holds
//   POST   /v1/leases/<id>/release          { caller } the holder gives it back
//   POST   /v1/leases/revoke                { id | run | runId | machine | person | job | secret, by? } ends every live lease that matches (service only): { revoked }
//   GET    /v1/leases?state=&run=&machine=&person=&job=&secret=   the leases, never a value (service only)
//   POST   /v1/approvals                    { person, secret, kind: once|standing, scope?, caller? (once), by? } a person's yes to a lease (201, service only): { approval }
//   GET    /v1/approvals?state=&person=&secret=&kind=   the approvals, never a value (service only)
//   POST   /v1/approvals/<id>/withdraw      { by? } takes an approval back and ends the leases lent under it (service only)
//   GET    /v1/access?secret=&person=&since=&limit=   who held which key and when, from the audit chain, (service only)
//   POST   /v1/job-tokens                   { person, job, secrets, ttlSec? } a job's token, once (service only, 201)
//   POST   /v1/job-tokens/<job>/revoke      ends the job's token and its leases (service only)
//
// A body is JSON of at most 64 KB; a response is never cached and the request log holds the method, the path and the status, never a body.
import { createServer as createHttpServer } from "node:http";
import { brokerKeyMatches } from "@assistant/core/broker-key.mjs";
import { BrokerError } from "@assistant/core/broker-client.mjs";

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

/**
 * @param {{ broker: ReturnType<typeof import("./leases.mjs").createBroker>, key: () => string, log?: (line: object) => void }} options `key` is read at each call: the file may be made after the broker starts.
 */
export function createBrokerServer({ broker, key, log = () => {} }) {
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
      const service = brokerKeyMatches(bearer, key());
      const job = service ? null : broker.jobCaller(bearer);
      if (!service && job === null) return send(401, { code: "unauthorized", message: "unauthorized" });
      const seg = url.pathname.split("/").filter(Boolean);
      if (seg[0] !== "v1") return send(404, { code: "not_found", message: "not found" });
      const body = await readJson(req);
      // A job names no caller: who it is comes from its token, whatever the body says.
      const caller = job ?? body.caller;
      const options = { allowJob: job !== null };
      const only = (what) => {
        if (job !== null) throw new BrokerError(403, "forbidden", `a job's token does not ${what}`);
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
          if (seg[3] === "release") return send(200, await broker.release(caller, seg[2], options));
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
      if (seg[1] === "access" && seg.length === 2 && req.method === "GET") {
        only("read the access record");
        const { limit, ...filter } = Object.fromEntries(url.searchParams);
        return send(200, await broker.access({ ...filter, ...(limit === undefined ? {} : { limit: Number(limit) }) }));
      }
      if (seg[1] === "job-tokens") {
        only("mint or end job tokens");
        const by = body.by && typeof body.by === "object" ? { label: body.by.label, email: body.by.email } : {};
        if (req.method === "POST" && seg.length === 2) return send(201, await broker.mintJob(body, by));
        if (req.method === "POST" && seg.length === 4 && seg[3] === "revoke" && JOB.test(seg[2])) return send(200, await broker.revokeJob(seg[2], by));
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
