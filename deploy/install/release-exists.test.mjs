// LOR-906: what the workflow's first step decides about a version before anything is built.
import { test } from "node:test";
import assert from "node:assert/strict";
import { releaseExists } from "./release-exists.mjs";

const answer = (status, { headers = {}, body = "" } = {}) => new Response(body, { status, headers });
const login = { user: "someone", token: `tok-${"z".repeat(12)}` };

/** A registry double: `manifest` is what it answers for the release's manifest once a bearer token is given. */
function registry(manifest) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, authorization: init.headers?.Authorization });
    if (u.startsWith("https://auth.example.test/token")) return init.headers.Authorization.startsWith("Basic ") ? answer(200, { body: JSON.stringify({ token: "pull-token" }) }) : answer(401);
    if (init.headers?.Authorization === "Bearer pull-token") return answer(manifest);
    return answer(401, { headers: { "www-authenticate": 'Bearer realm="https://auth.example.test/token",service="reg.example.test",scope="repository:owner/assistant-release:pull"' } });
  };
  return { fetchImpl, calls };
}

test("a version whose manifest the registry has is reported as existing", async () => {
  const { fetchImpl, calls } = registry(200);
  assert.equal(await releaseExists({ registry: "reg.example.test/owner", version: "1.4.0-rc.1", ...login, fetchImpl }), true);
  assert.ok(calls.some((c) => c.url === "https://reg.example.test/v2/owner/assistant-release/manifests/1.4.0-rc.1"));
});

test("a version the registry has no manifest for is free", async () => {
  const { fetchImpl } = registry(404);
  assert.equal(await releaseExists({ registry: "reg.example.test/owner", version: "1.4.0", ...login, fetchImpl }), false);
});

test("an answer that is neither found nor not found is never read as free", async () => {
  for (const status of [403, 429, 500]) {
    const { fetchImpl } = registry(status);
    await assert.rejects(releaseExists({ registry: "reg.example.test/owner", version: "1.4.0", ...login, fetchImpl }), new RegExp(`answered ${status}`));
  }
  await assert.rejects(releaseExists({ registry: "reg.example.test/owner", version: "1.4.0", ...login, fetchImpl: async () => { throw new Error("offline"); } }), /offline/);
});

test("a refused login stops the check, and the token never appears in the error", async () => {
  const fetchImpl = async (url, init = {}) => (String(url).startsWith("https://auth.example.test/token") ? answer(401) : answer(401, { headers: { "www-authenticate": 'Bearer realm="https://auth.example.test/token",service="s"' } }));
  await assert.rejects(releaseExists({ registry: "reg.example.test/owner", version: "1", ...login, fetchImpl }), (err) => /refused the login/.test(err.message) && !err.message.includes(login.token));
});
