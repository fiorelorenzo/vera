// The erasure proof's double of Google's token revocation (`https://oauth2.googleapis.com/revoke`), inside the throwaway installation: it writes each request
// down, and while the file `hold` is there it does not answer a revocation, which keeps the Settings service in the middle of an erasure for the proof to
// restart it. It is also the push service of the proof's devices (`/push/…`), which takes everything, and on 127.0.0.1:9699 a connector's provider that
// refuses every revocation.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createServer as createPlain } from "node:http";
import { createServer } from "node:https";

const dir = "/stub";
createServer({ key: readFileSync(`${dir}/server.key`), cert: readFileSync(`${dir}/server.crt`) }, (req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", async () => {
    // Not written down: the proof waits on this file for the first revocation.
    if (req.url.startsWith("/push/")) return res.writeHead(201).end();
    appendFileSync(`${dir}/requests.jsonl`, `${JSON.stringify({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString("utf8") })}\n`);
    while (existsSync(`${dir}/hold`)) await new Promise((resolve) => setTimeout(resolve, 500));
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
}).listen(443, "127.0.0.4", () => console.log("stub listens"));

// Its own file: the proof waits on the other for the first revocation at Google.
createPlain((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    if (!req.url.startsWith("/revoke")) return res.writeHead(401, { "www-authenticate": "Bearer" }).end();
    appendFileSync(`${dir}/oauth-requests.jsonl`, `${JSON.stringify({ url: req.url, body: Buffer.concat(chunks).toString("utf8") })}\n`);
    res.writeHead(503).end();
  });
}).listen(9699, "127.0.0.1");
