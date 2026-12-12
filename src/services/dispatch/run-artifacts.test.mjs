import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyIdentity } from "../../secrets/identity.mjs";
import { RUN_ARTIFACT_TOOLS, createRunArtifacts, emailOfUser } from "./run-artifacts.mjs";

const KEY = "k".repeat(40);
const tenant = {
  id: "t",
  access: { owner: "owner@example.test", ownerUserId: "u-owner" },
  inbox: { senders: [{ userId: "u-owner", email: "owner@example.test" }, { userId: "u-sam", email: "sam@example.test" }] },
};

/** A fake artifacts service: records each request, answers from `reply`. */
function service(reply) {
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    const [status, body] = reply(seen.at(-1));
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  return { seen, fetchFn };
}

test("a run publishes as its person and as itself, with the service's key and never the operator's", async () => {
  const s = service(() => [201, { slug: "page", url: "http://h/artifacts/page", createdAt: "2026-10-26T00:00:00Z", warnings: [] }]);
  const api = createRunArtifacts({ baseUrl: "http://127.0.0.1:8327/", token: () => "service-key", tenant, identityKey: () => KEY, fetchFn: s.fetchFn });
  await api.publish("lor-9", "u-sam", { slug: "page", title: "T", question: "Q?", html: "<p>x</p>" }, { conversationId: "conv-1" });
  const [req] = s.seen;
  assert.equal(req.url, "http://127.0.0.1:8327/artifacts");
  assert.equal(req.headers.authorization, "Bearer service-key");
  assert.equal(req.headers["x-assistant-run"], "lor-9");
  const who = verifyIdentity(req.headers["x-assistant-identity"], KEY, { aud: "artifacts" });
  assert.deepEqual([who.ok, who.identity.userId, who.identity.email], [true, "u-sam", "sam@example.test"], "the run's person, signed for the artifacts service");
  assert.equal(req.body.by, "lor-9");
  assert.equal(req.body.conversationId, "conv-1");
});

test("an owner's run (no stamp) is the owner; a person who cannot be identified publishes nothing", async () => {
  const s = service(() => [201, { slug: "p" }]);
  const api = createRunArtifacts({ baseUrl: "http://x", token: () => "t", tenant, identityKey: () => KEY, fetchFn: s.fetchFn });
  await api.publish("lor-9", null, { slug: "page", title: "T", question: "Q?", html: "h" });
  assert.equal(verifyIdentity(s.seen[0].headers["x-assistant-identity"], KEY, { aud: "artifacts" }).identity.userId, "u-owner");
  await assert.rejects(api.publish("lor-9", "u-ghost", { slug: "page", title: "T", question: "Q?", html: "h" }), /cannot be identified/);
  const noKey = createRunArtifacts({ baseUrl: "http://x", token: () => "t", tenant, identityKey: () => null, fetchFn: s.fetchFn });
  await assert.rejects(noKey.publish("lor-9", "u-sam", { slug: "page", title: "T", question: "Q?", html: "h" }), /cannot be identified/);
  assert.equal(s.seen.length, 1, "nothing reached the service for either");
});

test("a run cannot set what the service stamps: an argument it is not offered is refused, the project and author are the run's", async () => {
  const s = service(() => [201, { slug: "p" }]);
  const api = createRunArtifacts({ baseUrl: "http://x", token: () => "t", tenant, identityKey: () => KEY, fetchFn: s.fetchFn });
  await assert.rejects(api.publish("lor-9", null, { slug: "page", title: "T", question: "Q?", html: "h", runId: "lor-1" }), /unknown argument\(s\): runId/);
  await assert.rejects(api.publish("lor-9", null, { slug: "page", title: "T", question: "Q?", html: "h", userId: "u-owner" }), /unknown argument/);
  assert.equal(s.seen.length, 0);
  assert.deepEqual(RUN_ARTIFACT_TOOLS.map((t) => t.name), ["publish_artifact", "list_artifacts", "get_artifact"]);
  assert.equal("runId" in RUN_ARTIFACT_TOOLS[0].inputSchema.properties, false);
});

test("a run reads back its own artifacts only", async () => {
  const items = [{ slug: "aa", runId: "lor-9" }, { slug: "bb", runId: "lor-1" }, { slug: "cc" }];
  const s = service((req) => (req.url.endsWith("/artifacts") ? [200, { items }] : [200, items.find((i) => req.url.includes(`/artifacts/${i.slug}`))]));
  const api = createRunArtifacts({ baseUrl: "http://x", token: () => "t", tenant, identityKey: () => KEY, fetchFn: s.fetchFn });
  assert.deepEqual((await api.list("lor-9", null)).items.map((i) => i.slug), ["aa"]);
  assert.equal((await api.get("lor-9", null, "aa", false)).slug, "aa");
  await assert.rejects(api.get("lor-9", null, "bb", false), /not_found/);
  await assert.rejects(api.get("lor-9", null, "cc", false), /not_found/);
  await assert.rejects(api.get("lor-9", null, "../x", false), /invalid slug/);
});

test("the service's refusal reaches the worker with its code", async () => {
  const api = createRunArtifacts({ baseUrl: "http://x", token: () => "t", tenant, identityKey: () => KEY, fetchFn: service(() => [409, { error: { code: "exists", message: "page already exists" } }]).fetchFn });
  await assert.rejects(api.publish("lor-9", null, { slug: "page", title: "T", question: "Q?", html: "h" }), /exists: page already exists/);
});

test("the email of a person is the inbox's, or the owner's for the owner", () => {
  assert.equal(emailOfUser(tenant, "u-sam"), "sam@example.test");
  assert.equal(emailOfUser(tenant, "u-ghost"), null);
});
