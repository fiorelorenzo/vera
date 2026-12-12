// The GitHub proof's stand-in server (`stub-github.mjs`) is the judge of the proof: a stand-in that let a wrong token through would make "the token reached GitHub" say nothing.
// These tests pin its judgement over HTTP with a real git client: who is let into a repository and with what, what a manifest and an authorization redirect to, and what its log holds.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHandler, gitPath, seed } from "./stub-github.mjs";
import { createGithubModel } from "./github-model.mjs";
import { manifestFor } from "../../../src/tenant/github-app.mjs";

// The server runs in this process: a git command that talks to it must not block the event loop that answers it.
const gitAsync = promisify(execFile);
const CONTROL = `control-${"c".repeat(20)}`;
const dir = mkdtempSync(join(tmpdir(), "stub-github-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("gitPath: a repository is the same with or without .git, and only the smart-HTTP paths are git's", () => {
  assert.deepEqual(gitPath("/acme/widgets.git/info/refs"), { owner: "acme", name: "widgets", rest: "/info/refs" });
  assert.deepEqual(gitPath("/acme/widgets/git-receive-pack"), { owner: "acme", name: "widgets", rest: "/git-receive-pack" });
  assert.equal(gitPath("/acme/widgets/objects/info/packs"), null);
  assert.equal(gitPath("/api/v3/user"), null);
});

test("the server: the manifest and the authorization redirect, an installation token opens only its repository, a push needs write, a token that ran out is refused, the log holds no token", async () => {
  const root = join(dir, "git");
  seed(root);
  const logFile = join(dir, "requests.jsonl");
  const model = createGithubModel({ host: "git.stub.test", tokenTtlSec: 3600 });
  const server = createServer(createHandler({ root, logFile, host: "git.stub.test", control: CONTROL, model }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, headers = {}) => fetch(`${base}${path}`, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const control = (path, body) => post(path, body, { "x-stub-control": CONTROL });
  try {
    // the controls are the proof's alone
    assert.equal((await post("/_stub/person", { login: "x" })).status, 404);
    assert.equal((await control("/_stub/person", { login: "alice-gh", repos: { "acme/widgets": "write" } })).status, 200);
    await control("/_stub/person", { login: "an-admin" });

    // the manifest form: GitHub's page for a signed-in person answers a redirect with a one-time code and the state
    const manifest = manifestFor({ name: "Proof app", domain: "proof.example.test" });
    const form = (extra = {}) => fetch(`${base}/settings/apps/new?state=abc`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...extra }, body: new URLSearchParams({ manifest: JSON.stringify(manifest) }) });
    assert.equal((await form()).status, 401, "nobody is signed in to GitHub");
    const made = await form({ "x-stub-login": "an-admin" });
    assert.equal(made.status, 302);
    const back = new URL(made.headers.get("location"));
    assert.equal(back.origin + back.pathname, "https://proof.example.test/api/tenant/github/app/callback");
    assert.equal(back.searchParams.get("state"), "abc");
    const conversion = await post(`/api/v3/app-manifests/${back.searchParams.get("code")}/conversions`, undefined);
    assert.equal(conversion.status, 201);
    const app = await conversion.json();
    assert.equal((await post(`/api/v3/app-manifests/${back.searchParams.get("code")}/conversions`, undefined)).status, 404, "a code converts once");
    assert.equal((await control("/_stub/install", { account: "acme", repos: ["acme/widgets"] })).status, 200);

    // the authorization page, then the token endpoint
    const authorize = new URL(`${base}/login/oauth/authorize`);
    authorize.search = new URLSearchParams({ client_id: app.client_id, redirect_uri: "https://proof.example.test/api/tenant/github/user/callback", state: "xyz" }).toString();
    assert.equal((await fetch(authorize, { redirect: "manual" })).status, 404, "nobody is signed in");
    const approved = await fetch(authorize, { redirect: "manual", headers: { "x-stub-login": "alice-gh" } });
    assert.equal(approved.status, 302);
    const code = new URL(approved.headers.get("location")).searchParams.get("code");
    const tokens = await (await post("/login/oauth/access_token", { client_id: app.client_id, client_secret: app.client_secret, code })).json();
    assert.match(tokens.access_token, /^ghu_/);

    // an installation token for the one repository, made with the app's signed token
    const { appJwt } = await import("../../../src/tenant/github-app.mjs");
    const jwt = appJwt({ issuer: app.client_id, privateKey: app.pem });
    const installation = await (await fetch(`${base}/api/v3/repos/acme/widgets/installation`, { headers: { authorization: `Bearer ${jwt}` } })).json();
    const minted = await (await post(`/api/v3/app/installations/${installation.id}/access_tokens`, { repositories: ["widgets"], permissions: { contents: "write", pull_requests: "write" } }, { authorization: `Bearer ${jwt}` })).json();
    const basic = (token) => ({ authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` });
    const get = (path, headers = {}) => fetch(`${base}${path}`, { headers });
    assert.equal((await get("/acme/widgets/info/refs?service=git-upload-pack")).status, 401, "a private repository needs a token");
    assert.equal((await get("/acme/widgets/info/refs?service=git-upload-pack", basic(tokens.access_token))).status, 401, "a person's own token opens nothing over git");
    assert.equal((await get("/acme/widgets/info/refs?service=git-upload-pack", basic(minted.token))).status, 200);
    assert.equal((await get("/acme/gadgets/info/refs?service=git-upload-pack", basic(minted.token))).status, 404, "narrowed to widgets alone");
    assert.equal((await get("/acme/open/info/refs?service=git-upload-pack")).status, 200, "the open repository is served to anyone to fetch");
    assert.equal((await get("/acme/open/info/refs?service=git-receive-pack")).status, 401, "and to nobody to push");

    // a real clone and push with the narrowed token
    const clone = join(dir, "clone");
    const url = new URL(base);
    await gitAsync("git", ["clone", "-q", `http://x-access-token:${minted.token}@${url.host}/acme/widgets`, clone]);
    assert.match(readFileSync(join(clone, "README.md"), "utf8"), /widgets/);
    const identity = ["-c", "user.name=t", "-c", "user.email=t@t"];
    execFileSync("git", ["-C", clone, ...identity, "checkout", "-q", "-b", "dispatch/x"]);
    writeFileSync(join(clone, "x.txt"), "x\n");
    execFileSync("git", ["-C", clone, ...identity, "add", "."]);
    execFileSync("git", ["-C", clone, ...identity, "commit", "-q", "-m", "x"]);
    await gitAsync("git", ["-C", clone, "push", "-q", "origin", "HEAD"]);
    assert.match(execFileSync("git", ["-C", join(root, "acme/widgets.git"), "branch", "--list"], { encoding: "utf8" }), /dispatch\/x/);

    // a read-only token cannot push
    const readOnly = await (await post(`/api/v3/app/installations/${installation.id}/access_tokens`, { repositories: ["widgets"], permissions: { contents: "read" } }, { authorization: `Bearer ${jwt}` })).json();
    assert.equal((await get("/acme/widgets/info/refs?service=git-receive-pack", basic(readOnly.token))).status, 403);

    // a token that ran out is refused: the replay of the oldest installation token, with the clock of the model moved on
    model.state.tokens.get(minted.token).expires = Date.now() - 1;
    assert.equal((await get("/acme/widgets/info/refs?service=git-upload-pack", basic(minted.token))).status, 401);
    const replay = await (await fetch(`${base}/_stub/oldest-installation-token`, { headers: { "x-stub-control": CONTROL } })).json();
    assert.deepEqual([replay.ok, replay.status], [false, 401]);

    // the log: who was it, never the token
    const log = readFileSync(logFile, "utf8");
    for (const secret of [minted.token, readOnly.token, tokens.access_token, tokens.refresh_token, app.client_secret, app.pem.split("\n")[2]]) assert.equal(log.includes(secret), false, "the log holds no secret");
    const lines = log.trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(lines.some((l) => l.method === "git" && l.op === "push" && l.auth.startsWith("installation:") && l.status === 200), "an authenticated push is logged as such");
    assert.ok(lines.some((l) => l.method === "git" && l.auth.startsWith("expired") && l.status === 401), "a token that ran out is logged as such");
  } finally {
    server.close();
  }
});
