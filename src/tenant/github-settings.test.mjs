// LOR-813: the dispatch side's client of the Settings service's GitHub routes, and the clone token path (the repository sync and the fetch a run makes before it cuts its worktree).
import test from "node:test";
import assert from "node:assert/strict";
import { createCloneTokens, createGithubSettings, createSkillsAuth } from "./github-settings.mjs";
import { cloneTokensFor } from "./github-settings.mjs";
import { verifyIdentity } from "../secrets/identity.mjs";

const IDENTITY_KEY = "i".repeat(64);
const MINUTE = 60_000;
const tenant = { id: "homebase", settings: { url: "http://settings.test:9100" }, access: { owner: "owner@example.com", ownerUserId: "u-owner" }, credentials: {}, dispatch: { repos: [{ url: "https://github.com/acme/widgets" }] } };

/** A `fetch` that answers like the Settings service and writes down what it was asked. */
function fakeFetch(answer) {
  const seen = [];
  const fetchFn = async (url, init) => {
    const identity = verifyIdentity(init.headers["x-assistant-identity"], IDENTITY_KEY, { aud: "settings" });
    seen.push({ url, bearer: init.headers.authorization, who: identity.ok ? identity.identity : null, body: JSON.parse(init.body) });
    const { status = 200, body } = answer(seen.at(-1), seen.length);
    return { status, text: async () => JSON.stringify(body) };
  };
  return { fetchFn, seen };
}

const settingsOver = (fetchFn) => createGithubSettings({ tenant, fetchFn, key: () => "bearer", identityKey: () => IDENTITY_KEY });

test("a clone token is asked for one repository as the owner (the sync has no person), read-only is Settings' to decide, and it is held until ten minutes before it expires", async () => {
  let clock = Date.parse("2026-11-03T10:00:00Z");
  const { fetchFn, seen } = fakeFetch((_request, n) => ({ body: { token: `ghs_clone_${n}`, expiresAt: new Date(clock + 60 * MINUTE).toISOString() } }));
  const tokens = createCloneTokens({ settings: settingsOver(fetchFn), now: () => clock });
  const repo = { host: "github.com", owner: "acme", repo: "widgets" };
  assert.deepEqual(await tokens(repo), { origin: "https://github.com", token: "ghs_clone_1" });
  assert.equal(seen[0].url, "http://settings.test:9100/v1/github/clone-token");
  assert.deepEqual(seen[0].body, { repo: "acme/widgets", host: "github.com" }, "exactly this one repository");
  assert.equal(seen[0].bearer, "Bearer bearer");
  assert.deepEqual({ uid: seen[0].who.userId, email: seen[0].who.email }, { uid: "u-owner", email: "owner@example.com" });
  clock += 49 * MINUTE;
  assert.equal((await tokens({ ...repo, owner: "Acme" })).token, "ghs_clone_1", "held, whatever the case of the name");
  assert.equal(seen.length, 1);
  clock += 2 * MINUTE;
  assert.equal((await tokens(repo)).token, "ghs_clone_2", "renewed inside the last ten minutes");
  await tokens({ host: "github.com", owner: "acme", repo: "gadgets" });
  assert.equal(seen.at(-1).body.repo, "acme/gadgets", "one token per repository");
});

test("a repository the app cannot make a token for is null, is asked about again next time, and never an error", async () => {
  let installed = false;
  const { fetchFn, seen } = fakeFetch(() => (installed ? { body: { token: "ghs_x", expiresAt: new Date(Date.now() + 60 * MINUTE).toISOString() } } : { status: 404, body: { ok: false, code: "not_installed", message: "not installed" } }));
  const tokens = createCloneTokens({ settings: settingsOver(fetchFn) });
  const repo = { host: "github.com", owner: "acme", repo: "widgets" };
  assert.equal(await tokens(repo), null);
  installed = true;
  assert.equal((await tokens(repo)).token, "ghs_x");
  assert.equal(seen.length, 2);
  const down = createCloneTokens({ settings: settingsOver(async () => { throw new Error("ECONNREFUSED"); }) });
  assert.equal(await down(repo), null);
});

test("a person's calls are signed as that person, and Settings' refusal words come back unchanged with its code", async () => {
  const { fetchFn, seen } = fakeFetch((request) => (request.url.endsWith("/access") ? { body: { allowed: false, code: "not_connected", message: "Connect your GitHub." } } : { status: 403, body: { ok: false, code: "no_push", message: "You cannot push to acme/widgets." } }));
  const settings = settingsOver(fetchFn);
  const alice = { userId: "u-alice", email: "alice@example.com" };
  assert.deepEqual(await settings.access(alice, { repo: "acme/widgets" }), { known: true, allowed: false, code: "not_connected", message: "Connect your GitHub." });
  assert.deepEqual({ uid: seen[0].who.userId, email: seen[0].who.email, body: seen[0].body }, { uid: "u-alice", email: "alice@example.com", body: { repo: "acme/widgets", host: "github.com" } });
  assert.deepEqual(await settings.runToken(alice, { repo: "acme/widgets", host: "github.com" }, "write"), { ok: false, code: "no_push", message: "You cannot push to acme/widgets.", status: 403 });
  assert.deepEqual(seen.at(-1).body, { repo: "acme/widgets", host: "github.com", access: "write" }, "a run's token is asked for as read or write, never left to a default");
  // A person whose email is not known cannot be identified, and nothing is sent.
  const before = seen.length;
  assert.equal((await settings.access({ userId: "u-nobody" }, { repo: "acme/widgets" })).known, false);
  assert.equal(seen.length, before);
});

test("the fetch before a worktree: a repository of dispatch.repos gets its clone token, any other checkout none, and the list is read afresh", async () => {
  const { fetchFn, seen } = fakeFetch((_request, n) => ({ body: { token: `ghs_clone_${n}`, expiresAt: new Date(Date.now() + 60 * MINUTE).toISOString() } }));
  let current = { ...tenant };
  const clone = cloneTokensFor(tenant, { settings: settingsOver(fetchFn), load: () => current });
  assert.deepEqual(await clone({ remoteUrls: ["https://github.com/acme/widgets.git"] }), { origin: "https://github.com", token: "ghs_clone_1" });
  assert.equal(await clone({ remoteUrls: ["https://github.com/someone-else/widgets"] }), null, "a repository the list does not name is not asked about");
  assert.equal(await clone({ remoteUrls: ["/srv/widgets.git"] }), null);
  assert.equal(seen.length, 1);
  current = { ...tenant, dispatch: { repos: [] } };
  assert.equal(await clone({ remoteUrls: ["https://github.com/acme/widgets"] }), null, "removed from the list a moment ago: no token");
  current = tenant;
  assert.equal((await clone({ remoteUrls: ["https://github.com/acme/widgets"] })).token, "ghs_clone_1", "and back: the held one");
});

test("the skills token is asked for with the skills service's own bearer and no identity, held until ten minutes before it expires, and a refusal is held five minutes and thrown with Settings' own words", async () => {
  let clock = Date.parse("2026-11-20T10:00:00Z");
  let answer = (n) => ({ status: 200, body: { token: `ghs_skills_${n}`, expiresAt: new Date(clock + 60 * MINUTE).toISOString() } });
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push({ url, init });
    const { status, body } = answer(seen.length);
    return { status, text: async () => JSON.stringify(body) };
  };
  const auth = createSkillsAuth({ tenant, key: () => "skills-bearer", fetchFn, now: () => clock });
  assert.equal(await auth(), "ghs_skills_1");
  assert.equal(seen[0].url, "http://settings.test:9100/v1/github/skills-token");
  assert.equal(seen[0].init.headers.authorization, "Bearer skills-bearer");
  assert.equal(seen[0].init.headers["x-assistant-identity"], undefined, "it signs no one's identity");
  assert.equal(seen[0].init.body, undefined, "the tenant's own skills repository is Settings' to name, never this side's");
  clock += 49 * MINUTE;
  assert.equal(await auth(), "ghs_skills_1");
  assert.equal(seen.length, 1);
  clock += 2 * MINUTE;
  answer = () => ({ status: 404, body: { ok: false, code: "not_installed", message: "Install the app on acme/skills." } });
  await assert.rejects(auth(), /Install the app on acme\/skills\./);
  await assert.rejects(auth(), /Install the app on acme\/skills\./);
  await assert.rejects(auth(), /Install the app on acme\/skills\./);
  assert.equal(seen.length, 2, "three pushes' asks, one request");
  clock += 6 * MINUTE;
  answer = (n) => ({ status: 200, body: { token: `ghs_skills_${n}`, expiresAt: new Date(clock + 60 * MINUTE).toISOString() } });
  assert.equal(await auth(), "ghs_skills_3", "asked again after the window");
  const down = createSkillsAuth({ tenant, key: () => "k", fetchFn: async () => { throw new Error("ECONNREFUSED"); } });
  await assert.rejects(down(), /Settings service could not be reached/);
});
