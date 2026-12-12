// LOR-816: the subscription proxy as the isolated install proof has it: a stand-in at 127.0.0.1:8331 (where the real proxy listens) that answers what the memory gate's relay and the
// Settings service ask of it, and forwards the model call to the model double. The real proxy signs in to a person's Claude or ChatGPT plan, which a proof has no account of; everything
// on this side of it is the product's own: the relay in the gate's process, the `hindsight-relay` service, the socket, Hindsight, and the pool route of the Settings service.
//
//   node stub-proxy.mjs <config.json>     { "port": 8331, "double": "http://<dind ip>:4410", "accounts": [{ "name", "service", "email", "uid", "holders": ["service:memory", "<person's email>"] }] }
//
//   GET  /v8/management/credentials    the accounts, as the proxy lists them (with the pool's note: who each is given to)
//   POST /v1/chat/completions, /v1/responses, /v1/messages    the model call: recorded, its model's account prefix removed, and sent to the double on the same path
//   GET  /__seen                       what was recorded: path, model as asked, and a digest of the key presented (never the key)
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { poolNote } from "../../../src/providers/subscription-proxy.mjs";

const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
const seen = [];
const digest = (value) => createHash("sha256").update(String(value)).digest("hex");

const accounts = () => ({
  files: config.accounts.map((a) => ({
    name: a.name,
    provider: a.service,
    type: a.service,
    email: a.email,
    note: poolNote({ uid: a.uid, email: a.email, grants: a.holders.map((who) => ({ who, models: ["*"] })) }),
    created_at: "2026-11-01T00:00:00Z",
    status: "active",
  })),
});

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.method === "GET" && req.url === "/__seen") return send(200, seen);
    if (req.method === "GET" && req.url.startsWith("/v8/management/credentials")) return send(200, accounts());
    if (req.method === "POST" && /^\/v1\/(chat\/completions|responses|messages)$/.test(req.url)) {
      let json;
      try {
        json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return send(400, { error: "not JSON" });
      }
      const key = String(req.headers["x-api-key"] ?? String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
      seen.push({ at: new Date().toISOString(), path: req.url, model: json.model, key: digest(key) });
      const bare = String(json.model).replace(/^[^/]+\//, "");
      const body = Buffer.from(JSON.stringify({ ...json, model: bare }));
      const target = new URL(config.double);
      const out = request({ host: target.hostname, port: target.port, path: req.url, method: "POST", headers: { "content-type": "application/json", "content-length": body.length, authorization: "Bearer stub", "x-api-key": "stub", "anthropic-version": "2023-06-01" } }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, { "content-type": answer.headers["content-type"] ?? "application/json" });
        answer.pipe(res);
      });
      out.on("error", () => send(502, { error: "the model double did not answer" }));
      return out.end(body);
    }
    return send(404, { error: `the proof's stand-in proxy does not serve ${req.method} ${req.url}` });
  });
});
server.listen(config.port ?? 8331, "127.0.0.1", () => process.stdout.write(`stub subscription proxy listening on 127.0.0.1:${server.address().port}\n`));
