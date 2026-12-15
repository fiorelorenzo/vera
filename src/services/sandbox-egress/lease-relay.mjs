// The lease socket of a person's sandbox: how a job that holds a token (`jt_...`, minted by the workspace service for one run) uses `vera-lease` with no network at all.
//
// A run's container has no network interface, and the secrets broker is on the host's loopback. The directory of the person's own sockets is bound into every run of that person, so a second
// socket in it (`lease.sock`, beside `egress.sock`) is the one way to the broker, and this file is what listens on it. The image's entry pipes 127.0.0.1:3129 in the container to it and
// `vera-lease` (`deploy/lease/vera-lease`) speaks the dialect of a run's channel to that address: `GET /secrets`, `POST /leases`, `POST /leases/<id>/value`, `POST /leases/<id>/release`, the
// job's token as the bearer.
//
// It decides nothing. Each request is carried to the broker with the token the job presented, under the egress service's own key and with the person who owns THIS socket (`asRelayedJob`): the broker
// honours a job token only that way, and only for the person it was minted for, so a token that came in on another person's socket, or a token used anywhere else (the service that minted it included), is
// a 401. The broker alone knows which keys the token names and what the grants of that person's sandbox allow, and answers in its own words, which are turned back into `{ error, code }`. A token the broker
// does not know, one that ended with its run and one that never was all get the same 401. Four routes and nothing else (no reveal in one call, no list of leases, no revoke, no approvals).
import { chmodSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { BrokerError } from "../../secrets/broker-client.mjs";

const MAX_BODY = 4096;
const LEASE_ID = /^ls_[0-9a-f]{24}$/;
/** A job asks a few times a second at the most: this bounds a loop, not a use. */
const MAX_OPEN = 32;

const send = (res, status, body) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(text) }).end(text);
};

/** What the dialect of a run's channel says of a refusal: a sentence under `error` and the broker's code. */
const refusal = (err) => ({ error: err.message, code: err.code });

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) return { tooLarge: true };
    chunks.push(chunk);
  }
  if (size === 0) return { body: {} };
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return body !== null && typeof body === "object" && !Array.isArray(body) ? { body } : { bad: true };
  } catch {
    return { bad: true };
  }
}

/**
 * Listens on `socket` and carries a job's lease requests to the broker.
 * @param {{ socket: string, person: () => string, broker: Pick<ReturnType<typeof import("../../secrets/broker-client.mjs").createBrokerClient>, "asRelayedJob">, mode?: number }} options `person` is who owns the socket (its directory is that person's alone); `mode` is the socket's: only the service's user, which is the container's too (uid 1000), opens it; a test that runs as another user opens it up.
 * @returns {Promise<import("node:http").Server>} listening
 */
export async function serveLeaseRelay({ socket, broker, person, mode = 0o600 }) {
  const server = createServer(async (req, res) => {
    try {
      const auth = String(req.headers.authorization ?? "");
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (token === "") return send(res, 401, { error: "unauthorized" });
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      const used = /^\/leases\/([^/]+)\/(value|release)$/.exec(path);
      const route = req.method === "GET" && path === "/secrets" ? "grants" : req.method === "POST" && path === "/leases" ? "issue" : req.method === "POST" && used ? used[2] : null;
      if (route === null) return send(res, 404, { error: "not a route of this channel" });
      if (used && !LEASE_ID.test(used[1])) return send(res, 404, { error: "there is no such lease for this caller", code: "not_found" });
      const read = await readBody(req);
      if (read.tooLarge) return send(res, 413, { error: "the request is too large", code: "too_large" });
      if (read.bad) return send(res, 400, { error: "the body is a JSON object", code: "invalid" });
      const asked = read.body;
      const job = broker.asRelayedJob(token, person());
      try {
        if (route === "grants") return send(res, 200, await job.grants());
        if (route === "issue") {
          // A host is what a standing approval is tied to; the broker's own word for it is a scope. Nothing else of the body is carried: not `reveal`, not a caller.
          const host = typeof asked.host === "string" ? asked.host.toLowerCase() : null;
          return send(res, 201, await job.issue({ secret: asked.secret, ...(asked.ttlSec === undefined ? {} : { ttlSec: asked.ttlSec }), ...(host ? { scope: `host:${host}` } : {}) }));
        }
        return send(res, 200, await (route === "value" ? job.use(used[1]) : job.release(used[1])));
      } catch (err) {
        if (!(err instanceof BrokerError)) throw err;
        // A broker that does not answer is a 502 to the job, like a run's channel.
        return send(res, err.status === 503 ? 502 : err.status, refusal(err));
      }
    } catch {
      if (!res.headersSent) send(res, 500, { error: "failed" });
    }
  });
  server.maxConnections = MAX_OPEN;
  rmSync(socket, { force: true });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(socket, done);
  });
  chmodSync(socket, mode);
  return server;
}
