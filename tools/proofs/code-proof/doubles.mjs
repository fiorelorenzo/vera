#!/usr/bin/env node
// Everything of the outside world the code proof has, in one process in one container on the dind's default bridge: a name server that answers for
// `github.com`, `api.github.com` and `api.linear.app` with this container, for the installation's domain with the host and for the npm registry with its
// real address, those three over TLS, the
// model double on 4410, and a control API on 8000 by which the story delegates a card and reads what each double was told.
//
//   node doubles.mjs <config.json>
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { serveDns } from "./dns.mjs";
import { createGitHubDouble, initRepository } from "./github.mjs";
import { createLinearDouble } from "./linear.mjs";
import { createModelScript } from "./model.mjs";

const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
const here = dirname(process.argv[2]);
const at = (name) => join(here, name);

initRepository(config.repos);
const github = createGitHubDouble({ root: config.repos, appId: config.appId, appPublicKey: readFileSync(at("github-app.pub"), "utf8"), deliveryToken: readFileSync(at("github-delivery.token"), "utf8").trim() });
const linear = createLinearDouble({ webhookSecret: readFileSync(at("linear-webhook.secret"), "utf8").trim(), owner: config.owner, stranger: config.stranger, fixture: at("session-created-delegation.json"), webhookUrl: `https://${config.domain}/hooks/linear`, ca: at("ca.crt") });
const model = createModelScript({ retryAfterSeconds: config.retryAfterSeconds });

const { LLMock } = await import(pathToFileURL(join(here, "aimock", "dist", "index.js")).href);
const llm = new LLMock({ host: "0.0.0.0", port: 4410, strict: true });
llm.on({ predicate: () => true }, (request) => model.respond(request));
await llm.start();

serveDns({ "registry.npmjs.org": config.registry, "github.com": config.ip, "api.github.com": config.ip, "api.linear.app": config.ip, [config.domain]: config.gateway });

const bodyOf = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
};
const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const answered = (handle) => async (req, res) => {
  try {
    await handle(req, res, new URL(req.url, "https://double.invalid"));
  } catch (error) {
    console.error(`${req.method} ${req.headers.host}${req.url}: ${error.stack}`);
    if (!res.headersSent) send(res, 500, { message: error.message });
    else res.destroy();
  }
};

createTlsServer(
  { cert: readFileSync(at("server.crt")), key: readFileSync(at("server.key")) },
  answered(async (req, res, url) => {
    const host = String(req.headers.host).replace(/:443$/, "");
    if (host === "github.com") return github.web(req, res, url);
    const raw = await bodyOf(req);
    if (host === "api.linear.app") return send(res, ...linear.handle({ path: url.pathname, headers: req.headers, body: raw }));
    if (host === "api.github.com") return send(res, ...(await github.api(req.method, url, req.headers.authorization, raw.length ? JSON.parse(raw) : {})));
    return send(res, 404, { message: `no double of ${host}` });
  }),
).listen(443);

createServer(
  answered(async (req, res, url) => {
    const input = req.method === "POST" ? JSON.parse((await bodyOf(req)).toString() || "{}") : {};
    const route = `${req.method} ${url.pathname}`;
    if (route === "POST /delegate") return send(res, 200, await linear.delegate(input));
    if (route === "POST /replay") return send(res, 200, await linear.replay(input.delivery));
    if (route === "POST /card") return send(res, 200, linear.createIssue(input));
    if (route === "GET /linear") return send(res, 200, linear.state());
    if (route === "GET /github") return send(res, 200, await github.state());
    if (route === "POST /move") return send(res, 200, await linear.move(input));
    if (route === "POST /github/rounds") return send(res, 200, github.script(input.branch) ?? {});
    if (route === "GET /model") return send(res, 200, model.calls);
    return send(res, 404, { message: "not found" });
  }),
).listen(8000);

console.log("doubles listening");
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(0));
