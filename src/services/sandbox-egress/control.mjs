// How the workspace service asks the egress service for a person's socket: two routes on a Unix socket of the egress directory (`control.sock`), which no run is ever given.
//
//   POST /ensure   { userId, email }   200 { ok: true }, or 200 { ok: false, error } (nothing to bind: the run then goes without a network)
//   POST /forget   { userId }          200 { ok: true, removed }: the person is being erased, so their socket and logs go (`../../erasure`)
//   POST /logs     { userId }          200 { ok: true, logs: [{ name, text }] }: what their runs reached, for their export (`../workspace/export.mjs`)
//   POST /registries                   a socket of one check's own that reads the package registries: 200 { ok: true, name }, or { ok: false, error }
//   POST /registries/close  { name }   the check ended: the socket goes, and 200 { ok: true, refused: [host, ...] } says what it was refused
//
// The socket is mode 0600 in a directory only the two services mount; a run is given its own person's directory under it and nothing above.
import { chmodSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";

export const CONTROL_SOCKET = "control.sock";
const MAX_BODY = 4096;

/**
 * @param {{ egress: Pick<ReturnType<typeof import("./egress.mjs").createSandboxEgress>, "ensure" | "forget" | "openRegistries" | "closeRegistries">, dir: string }} options
 * @returns {Promise<import("node:http").Server>} listening
 */
export async function serveControl({ egress, dir }) {
  const socket = join(dir, CONTROL_SOCKET);
  rmSync(socket, { force: true });
  const server = createServer(async (req, res) => {
    const send = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method === "POST" && req.url === "/registries") return send(200, await egress.openRegistries());
    if (req.method !== "POST" || !["/ensure", "/forget", "/logs", "/registries/close"].includes(req.url)) return send(404, { ok: false, error: "not a route" });
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) return send(413, { ok: false, error: "too large" });
      chunks.push(chunk);
    }
    let who;
    try {
      who = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return send(400, { ok: false, error: "not JSON" });
    }
    if (req.url === "/ensure") return send(200, await egress.ensure({ userId: who?.userId, email: who?.email }));
    if (req.url === "/registries/close") return send(200, await egress.closeRegistries(String(who?.name)));
    try {
      if (req.url === "/logs") return send(200, { ok: true, logs: await egress.logs(who?.userId) });
      return send(200, { ok: true, removed: await egress.forget(who?.userId) });
    } catch (error) {
      return send(200, { ok: false, error: String(error?.message ?? error) });
    }
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(socket, done);
  });
  chmodSync(socket, 0o600);
  return server;
}

/**
 * The workspace service's side: `ensure(caller)`, `forget({ userId })`, `openRegistries()` and `closeRegistries(name)` resolve the service's answer or `{ ok: false, error }` and never reject, since a run goes on without a network when the egress service cannot be reached.
 * @param {{ dir: string, timeoutMs?: number }} options
 */
export function controlClient({ dir, timeoutMs = 10_000 }) {
  const socketPath = join(dir, CONTROL_SOCKET);
  const ask = (path, who) =>
    new Promise((resolve) => {
      const body = JSON.stringify(who);
      const req = request({ socketPath, path, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) }, timeout: timeoutMs }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          try {
            const answer = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            resolve(answer?.ok === true ? answer : { ok: false, error: String(answer?.error ?? `the egress service answered ${res.statusCode}`) });
          } catch {
            resolve({ ok: false, error: `the egress service answered ${res.statusCode} with no sense` });
          }
        });
      });
      req.on("timeout", () => req.destroy(new Error("the egress service did not answer in time")));
      req.on("error", (error) => resolve({ ok: false, error: error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "the egress service is not running" : error.message }));
      req.end(body);
    });
  return {
    ensure: ({ userId, email }) => ask("/ensure", { userId, email }),
    forget: ({ userId }) => ask("/forget", { userId }),
    logs: ({ userId }) => ask("/logs", { userId }),
    openRegistries: () => ask("/registries", {}),
    closeRegistries: (name) => ask("/registries/close", { name }),
  };
}
