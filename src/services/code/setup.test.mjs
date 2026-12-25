import { test } from "node:test";
import assert from "node:assert/strict";
import { administersFrom, createSetup } from "./setup.mjs";
import { TrackerError } from "./tracker.mjs";

const BINDING = "b".repeat(64);
const ADMIN = "owner@example.com";

function setup({ connect = async () => ({ workspace: "acme" }), clock = { at: 0 } } = {}) {
  const asked = [];
  const vera = {
    authorizeUrl: ({ state, redirectUri }) => `https://linear.test/authorize?state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}`,
    connect: (code, options) => (asked.push([code, options.redirectUri]), connect()),
    accessToken: async () => "token",
  };
  const made = createSetup({ domain: "vera.example.com", linear: new Map([["lin", vera]]), administers: (email) => email === ADMIN, app: null, projects: [], tokenOf: () => "", now: () => clock.at });
  const start = async (more = {}) => new URL((await made.handle("linear/start", { email: ADMIN, installation: "lin", binding: BINDING, host: "vera.example.com", ...more }))[1].url).searchParams;
  const finish = (state, more = {}) => made.handle("linear/finish", { email: ADMIN, binding: BINDING, state, code: "abc", ...more });
  return { made, asked, clock, start, finish };
}

test("the trip to Linear comes back once, to the same person in the same browser, within ten minutes", async () => {
  const s = setup();
  const page = await s.start();
  assert.equal(page.get("redirect_uri"), "https://vera.example.com/api/tenant/code/linear/callback");
  const state = page.get("state");
  assert.deepEqual(await s.finish(state), [200, { connected: true, workspace: "acme" }]);
  assert.deepEqual(s.asked, [["abc", "https://vera.example.com/api/tenant/code/linear/callback"]]);
  assert.equal((await s.finish(state))[0], 409, "a state is taken once");
  assert.equal((await s.finish((await s.start()).get("state"), { binding: "x".repeat(64) }))[0], 409);
  const late = (await s.start()).get("state");
  s.clock.at += 10 * 60_000;
  assert.equal((await s.finish(late))[0], 409);
  assert.equal(s.asked.length, 1, "no code was spent on any of the refused ones");
});

test("only an administrator, and what went wrong is said by name", async () => {
  const s = setup({ connect: async () => Promise.reject(new TrackerError("auth", "Linear gave no token (401 invalid_client)")) });
  assert.equal((await s.made.handle("linear/start", { email: "someone@example.com", installation: "lin", binding: BINDING }))[0], 403);
  assert.equal((await s.made.handle("checks", { email: "someone@example.com" }))[0], 403);
  assert.deepEqual((await s.finish((await s.start()).get("state"), { code: undefined, error: "access_denied" }))[1], { connected: false, problem: "denied" });
  assert.deepEqual((await s.finish((await s.start()).get("state")))[1], { connected: false, problem: "keys" });
});

test("the checks say what GitHub answers of the App, the installation, the branch and the token", async () => {
  const app = {
    itself: async () => ({ id: 1 }),
    protects: async (repo) => (repo === "example/app" ? false : Promise.reject(Object.assign(new Error("404"), { status: 404 }))),
  };
  const fetch = async (url) => new Response("{}", { status: url.endsWith("/git/refs") ? 403 : 200 });
  const made = createSetup({ domain: "vera.example.com", linear: new Map(), administers: () => true, app, projects: [{ id: "app", repos: [{ repo: "example/app", branch: "main" }, { repo: "example/site", branch: "main" }] }], tokenOf: () => "t", fetch });
  made.refused();
  const [status, answer] = await made.handle("checks", { email: ADMIN });
  assert.equal(status, 200);
  assert.ok(answer.webhookRefusedAt);
  assert.deepEqual(answer.github, {
    app: { ok: true },
    repositories: [
      { project: "app", repo: "example/app", installed: true, protected: false, token: "token_no_write" },
      { project: "app", repo: "example/site", installed: false, protected: null, token: "token_no_write" },
    ],
  });
});

test("the trip starts on the main domain only, and who administers is read when asked", async () => {
  const s = setup();
  assert.deepEqual(await s.made.handle("linear/start", { email: ADMIN, installation: "lin", binding: BINDING, host: "alias.example.com" }), [409, { error: "main_domain", domain: "vera.example.com" }]);
  const admins = new Set();
  const administers = administersFrom(() => ({ admins }), (tenant, email) => tenant.admins.has(email));
  assert.equal(administers("new@example.com"), false);
  admins.add("new@example.com");
  assert.equal(administers("new@example.com"), true);
  assert.equal(administersFrom(() => { throw new Error("does not load"); }, () => true)("new@example.com"), false);
});
