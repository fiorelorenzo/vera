import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { createGitHubApp } from "./github-app.mjs";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

/** A double of GitHub's API: the App's installation on the repository, its tokens and the rules of its branches. */
function github(rules = {}, rulesets = []) {
  const asked = [];
  const send = async (url, { method, headers, body }) => {
    const path = new URL(url).pathname;
    asked.push({ method, path, bearer: headers.authorization.slice(7), body: body ? JSON.parse(body) : null });
    const answer = (status, data) => new Response(JSON.stringify(data), { status });
    if (path === "/repos/example/app/installation") return answer(200, { id: 7 });
    if (path === "/app/installations/7/access_tokens") return answer(201, { token: "ghs_minted" });
    if (path.startsWith("/repos/example/app/rules/branches/")) return answer(200, rules[decodeURIComponent(path.split("/").pop())] ?? []);
    if (path === "/repos/example/app/rulesets") return answer(200, rulesets.map(({ id, target, enforcement }) => ({ id, target, enforcement })));
    const one = rulesets.find((set) => path === `/repos/example/app/rulesets/${set.id}`);
    if (one) return answer(200, one);
    return answer(404, { message: "Not Found" });
  };
  return { asked, app: createGitHubApp({ appId: 42, privateKey: () => privateKey, fetch: send, now: () => 1_000_000_000 }) };
}

test("a run's token is of one repository, with contents and pull requests alone, asked with the App's own signed token", async () => {
  const { app, asked } = github();
  assert.equal(await app.pushToken("example/app"), "ghs_minted");
  await app.readToken("example/app");
  const minted = asked.filter((call) => call.method === "POST").map((call) => call.body);
  assert.deepEqual(minted, [
    { repositories: ["app"], permissions: { contents: "write", pull_requests: "write" } },
    { repositories: ["app"], permissions: { contents: "read" } },
  ]);
  const [head, claims, signature] = asked[0].bearer.split(".");
  assert.ok(verify("RSA-SHA256", Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(signature, "base64url")));
  assert.deepEqual(JSON.parse(Buffer.from(claims, "base64url")), { iat: 999_940, exp: 1_000_540, iss: "42" });
});

test("a branch is protected by a ruleset that restricts its updates, and a required approval is not one", async () => {
  const { app } = github({
    locked: [{ type: "update" }],
    "release/1": [{ type: "pull_request", parameters: { required_approving_review_count: 2 } }, { type: "required_status_checks" }],
  });
  assert.deepEqual(await Promise.all(["locked", "release/1", "open"].map((branch) => app.protects("example/app", branch))), [true, false, false]);
  await assert.rejects(app.protects("example/other", "main"), /404/);
});

test("a tag is protected when active rulesets that cover it restrict both its creation and its update", async () => {
  const set = (id, include, types, { enforcement = "active", exclude = [] } = {}) => ({ id, target: "tag", enforcement, conditions: { ref_name: { include, exclude } }, rules: types.map((type) => ({ type })) });
  const tag = (rulesets, name = "v2000-01-01-0000000") => github({}, rulesets).app.protectsTag("example/app", name);
  assert.equal(await tag([set(1, ["refs/tags/v*"], ["creation", "update"])]), true);
  assert.equal(await tag([set(1, ["~ALL"], ["creation"]), set(2, ["refs/tags/v*"], ["update"])]), true);
  assert.equal(await tag([set(1, ["refs/tags/v*"], ["creation", "deletion"])]), false);
  assert.equal(await tag([set(1, ["refs/tags/v*"], ["creation", "update"], { enforcement: "evaluate" })]), false);
  assert.equal(await tag([set(1, ["refs/tags/v*"], ["creation", "update"], { exclude: ["refs/tags/v2000-*"] })]), false);
  assert.equal(await tag([set(1, ["refs/tags/v*"], ["creation", "update"])], "release/2000-01-01"), false);
});
