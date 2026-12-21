#!/usr/bin/env node
// The sidecar of the company sign-in proof, run by the base image's node inside the head's network namespace (`tools/oidc-stack.mjs`):
// the provider double over https, and a stand-in for the one call the head makes to the Settings service that a sign-in proof needs
// (the roster change when an administrator ends a person's access). `node serve.mjs --config <file> --tls <dir>`.
//
// The provider listens on every address of the namespace because compose publishes its port to the host's loopback for the proof's own client
// (the head does the same on its port, `HOST=0.0.0.0` in `tools/ci-boot.mjs`): nothing outside the container's loopback publication reaches it.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { startIdpDouble } from "./idp-double.mjs";
import { IDENTITIES } from "./identities.mjs";

const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const config = JSON.parse(readFileSync(arg("--config"), "utf8"));
const tlsDir = arg("--tls");

const idp = await startIdpDouble({
  clientId: config.clientId,
  clientSecret: config.clientSecret,
  redirectUris: [config.redirectUri],
  identities: IDENTITIES,
  host: "0.0.0.0",
  port: config.port,
  issuer: config.issuer,
  tls: { key: readFileSync(join(tlsDir, "key.pem")), cert: readFileSync(join(tlsDir, "cert.pem")) },
});
console.log(`provider double ${idp.issuer} listening on ${idp.port}`);

const settings = createServer((req, res) => {
  const known = req.headers.authorization === `Bearer ${config.settingsKey}`;
  const ok = known && req.method === "POST" && req.url === "/v1/people/end-access";
  res.writeHead(ok ? 200 : known ? 404 : 401, { "content-type": "application/json" });
  res.end(JSON.stringify(ok ? { unchanged: false, job: "proof" } : { code: known ? "not_found" : "unauthorized" }));
});
settings.listen(config.settingsPort, "127.0.0.1", () => console.log(`settings stand-in on 127.0.0.1:${config.settingsPort}`));
