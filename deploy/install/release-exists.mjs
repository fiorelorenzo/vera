#!/usr/bin/env node
// LOR-906: refuse to publish a release version that already exists. `assistant-release:<version>` is what an install pins by digest, so moving the tag to a new build would make two installs
// that say they run one version run different code, and an update to that version would no longer be reproducible. The workflow calls this before it builds anything.
//
//   node deploy/install/release-exists.mjs --registry ghcr.io/<owner> --version <1.4.0>
//
// Asks the registry's own HTTP API (OCI distribution) for the manifest of `<registry>/assistant-release:<version>`, with the workflow's login (`ASSISTANT_REGISTRY_USER`, `ASSISTANT_REGISTRY_TOKEN`), so it
// needs neither a Docker engine nor a stored login. Exit 0: the tag is free. Exit 1: it exists, or the registry could not say (an answer that is not a plain "no such manifest" is never read as free).
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ACCEPT = ["application/vnd.oci.image.index.v1+json", "application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json", "application/vnd.docker.distribution.manifest.v2+json"].join(", ");

/**
 * Whether `<registry>/assistant-release:<version>` is in the registry.
 *
 * @param {{ registry: string, version: string, user: string, token: string, fetchImpl?: typeof fetch }} args
 * @returns {Promise<boolean>} true when the tag exists, false when the registry says there is no such manifest.
 */
export async function releaseExists({ registry, version, user, token, fetchImpl = fetch }) {
  const [host, ...path] = registry.replace(/\/+$/, "").split("/");
  if (!host || !path.length) throw new Error(`the registry prefix ${JSON.stringify(registry)} is not <host>/<owner>`);
  const url = `https://${host}/v2/${[...path, "assistant-release"].join("/")}/manifests/${encodeURIComponent(version)}`;
  const basic = `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`;
  const ask = (authorization) => fetchImpl(url, { method: "GET", headers: { Accept: ACCEPT, ...(authorization ? { Authorization: authorization } : {}) } });
  let res = await ask(null);
  if (res.status === 401) {
    // The registry's token service (the OCI "Bearer" challenge): ask it for a pull token with the login, then repeat the question.
    const challenge = /^Bearer\s+(.*)$/i.exec(res.headers.get("www-authenticate") ?? "")?.[1];
    if (!challenge) throw new Error(`${host} answered 401 without a token service to ask`);
    const params = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    if (!params.realm) throw new Error(`${host}'s 401 names no token service`);
    const tokenUrl = new URL(params.realm);
    if (params.service) tokenUrl.searchParams.set("service", params.service);
    tokenUrl.searchParams.set("scope", params.scope || `repository:${path.join("/")}/assistant-release:pull`);
    const granted = await fetchImpl(tokenUrl, { headers: { Authorization: basic } });
    if (!granted.ok) throw new Error(`${tokenUrl.host} refused the login (${granted.status})`);
    const body = await granted.json();
    const bearer = body.token ?? body.access_token;
    if (!bearer) throw new Error(`${tokenUrl.host} gave no token`);
    res = await ask(`Bearer ${bearer}`);
  }
  if (res.status === 200) return true;
  // A package that does not exist yet answers 404 (or the registry's own "name unknown"): the first release of a registry.
  if (res.status === 404) return false;
  throw new Error(`${host} answered ${res.status} for ${url}: cannot tell whether the release exists`);
}

async function main() {
  const { values } = parseArgs({ options: { registry: { type: "string", default: process.env.ASSISTANT_REGISTRY }, version: { type: "string" } } });
  const fail = (message) => { console.error(`release-exists: ${message}`); process.exit(1); };
  if (!values.registry) fail("--registry <host>/<owner> (or ASSISTANT_REGISTRY) is required");
  if (!values.version) fail("--version is required");
  const { ASSISTANT_REGISTRY_USER: user, ASSISTANT_REGISTRY_TOKEN: token } = process.env;
  if (!user) fail("ASSISTANT_REGISTRY_USER is not set");
  if (!token) fail("ASSISTANT_REGISTRY_TOKEN is not set");
  let exists;
  try {
    exists = await releaseExists({ registry: values.registry, version: values.version, user, token });
  } catch (err) {
    fail(err.message);
  }
  if (exists) fail(`${values.registry}/assistant-release:${values.version} is already published: a release is never moved; choose a new version`);
  console.log(`${values.registry}/assistant-release:${values.version} is free`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
