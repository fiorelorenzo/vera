// LOR-800: the Google wizard proof's stand-in for Google (`stub-google.mjs`), against a real HTTPS client with a throwaway CA and the request shapes google-auth-oauthlib sends (the
// authorization request with PKCE S256 and `login_hint`, the code exchange with the client's id and secret in the body, the refresh): the strictness that makes a wrong client or a wrong
// verifier fail, who is signed in, and that the log holds no secret. No Docker.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_HOST, AUTH_HOST, GOOGLE_NAMES, TOKEN_HOST, createGoogleStub, listenTls, redirectProblem } from "./stub-google.mjs";

const REDIRECT = "http://localhost:8772/oauth2callback";
const SCOPES = "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/calendar";

/** A CA made now and a certificate of it for each name. The CA's key is thrown away with the directory. */
function makePki(names) {
  const dir = mkdtempSync(join(tmpdir(), "stub-google-pki-"));
  const openssl = (args) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  openssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=stub-google test CA"]);
  openssl(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", `/CN=${names[0]}`]);
  writeFileSync(join(dir, "san.cnf"), `subjectAltName=${names.map((n) => `DNS:${n}`).join(",")}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
  openssl(["x509", "-req", "-in", "server.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.crt", "-days", "2", "-extfile", "san.cnf"]);
  const pki = { ca: readFileSync(join(dir, "ca.crt")), cert: readFileSync(join(dir, "server.crt")), key: readFileSync(join(dir, "server.key")) };
  rmSync(dir, { recursive: true, force: true });
  return pki;
}

const pki = makePki(GOOGLE_NAMES);

/** Client ids and secrets made now: the shape of Google's (an id ending `.apps.googleusercontent.com`, a secret with a `GOCSPX-` prefix), never a literal of this file. */
const makeClient = (label) => ({ label, id: `${Math.floor(Math.random() * 9e11) + 1e11}-${randomBytes(12).toString("hex")}.apps.googleusercontent.com`, secret: ["GOCSPX", randomBytes(21).toString("base64url")].join("-") });
const ACCOUNTS = [{ email: "work@example.test" }, { email: "main@example.test" }, { email: "other@example.test" }, { email: "deny@example.test", deny: true }];

async function start(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "stub-google-"));
  const clients = [makeClient("main"), makeClient("work")];
  let clock = 1_700_000_000_000;
  const stub = createGoogleStub({ clients, accounts: ACCOUNTS, defaultAccount: "other@example.test", logFile: join(dir, "log.jsonl"), secretsFile: join(dir, "seen.jsonl"), now: () => clock, ...options });
  const listening = await listenTls(stub, { cert: pki.cert, key: pki.key, listen: [{ address: "127.0.0.1", port: 0 }] });
  t.after(async () => {
    await listening.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const port = listening.ports[0];
  const call = (host, path, { method = "GET", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = httpsRequest({ host: "127.0.0.1", port, path, method, servername: host, ca: pki.ca, headers: { host, ...(body !== undefined ? { "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(body) } : {}), ...headers } }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      req.on("error", reject);
      req.end(body);
    });
  return { stub, dir, clients, call, tick: (ms) => { clock += ms; }, seen: () => readFileSync(join(dir, "seen.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
}

/** What oauthlib makes: a 43 to 128 character verifier of letters and digits, and its S256 challenge, unpadded base64url. */
const pkce = () => {
  const verifier = Array.from(randomBytes(64), (b) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[b % 62]).join("");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

/** The authorization request google-auth-oauthlib makes, answered as the person's browser would (the redirect is read, not followed). */
async function authorize(s, client, { hint = "work@example.test", challenge, state = randomBytes(16).toString("base64url"), redirect = REDIRECT, extra = {} } = {}) {
  const url = new URL(`https://${AUTH_HOST}/o/oauth2/auth`);
  const fields = { response_type: "code", client_id: client.id, redirect_uri: redirect, scope: SCOPES, state, code_challenge: challenge, code_challenge_method: "S256", access_type: "offline", prompt: "consent", login_hint: hint, ...extra };
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) url.searchParams.set(k, v);
  const res = await s.call(AUTH_HOST, url.pathname + url.search);
  return { res, state, location: res.headers.location ? new URL(res.headers.location) : null };
}

const exchange = (s, client, fields, { secret = client.secret, id = client.id } = {}) =>
  s.call(TOKEN_HOST, "/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", client_id: id, client_secret: secret, redirect_uri: REDIRECT, ...fields }).toString() });

/** A complete sign-in up to the access token: what the Google Workspace server does. */
async function signIn(s, client, hint) {
  const { verifier, challenge } = pkce();
  const a = await authorize(s, client, { hint, challenge });
  assert.equal(a.res.status, 302, a.res.text);
  const code = a.location.searchParams.get("code");
  const tokens = await exchange(s, client, { code, code_verifier: verifier });
  return { a, code, verifier, tokens };
}

test("a sign-in: the redirect carries the code and the state, the token needs the client and the verifier, and the account is the one the hint names", async (t) => {
  const s = await start(t);
  const client = s.clients[1];
  const { a, tokens } = await signIn(s, client, "work@example.test");
  assert.equal(a.location.origin + a.location.pathname, REDIRECT);
  assert.equal(a.location.searchParams.get("state"), a.state);
  assert.equal(tokens.status, 200, tokens.text);
  assert.equal(tokens.json.token_type, "Bearer");
  assert.match(tokens.json.access_token, /^ya29\./);
  assert.ok(tokens.json.refresh_token);
  assert.equal(tokens.json.scope, SCOPES);

  const me = await s.call(API_HOST, "/oauth2/v2/userinfo?alt=json", { headers: { authorization: `Bearer ${tokens.json.access_token}` } });
  assert.equal(me.status, 200);
  assert.equal(me.json.email, "work@example.test");
  const calendars = await s.call(API_HOST, "/calendar/v3/users/me/calendarList?alt=json", { headers: { authorization: `Bearer ${tokens.json.access_token}` } });
  assert.equal(calendars.status, 200);
  assert.ok(calendars.json.items.some((c) => c.id === "work@example.test" && c.primary === true));

  // The refresh: the client again, the refresh token, a new access token for the same account.
  const refreshed = await s.call(TOKEN_HOST, "/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", client_id: client.id, client_secret: client.secret, refresh_token: tokens.json.refresh_token }).toString() });
  assert.equal(refreshed.status, 200, refreshed.text);
  const again = await s.call(API_HOST, "/oauth2/v2/userinfo", { headers: { authorization: `Bearer ${refreshed.json.access_token}` } });
  assert.equal(again.json.email, "work@example.test");
});

test("login_hint chooses who signs in; an unknown hint is answered as the chooser's default; an account that refuses is access_denied with the state", async (t) => {
  const s = await start(t);
  const client = s.clients[0];
  const as = async (hint) => {
    const r = await signIn(s, client, hint);
    return (await s.call(API_HOST, "/oauth2/v2/userinfo", { headers: { authorization: `Bearer ${r.tokens.json.access_token}` } })).json.email;
  };
  assert.equal(await as("main@example.test"), "main@example.test");
  assert.equal(await as("MAIN@Example.test"), "main@example.test");
  assert.equal(await as("nobody@example.test"), "other@example.test");

  const { challenge } = pkce();
  const denied = await authorize(s, client, { hint: "deny@example.test", challenge });
  assert.equal(denied.res.status, 302);
  assert.equal(denied.location.searchParams.get("error"), "access_denied");
  assert.equal(denied.location.searchParams.get("state"), denied.state);
  assert.equal(denied.location.searchParams.get("code"), null);
});

test("the token endpoint is strict: a wrong secret, an unknown client, another client's code, a wrong or missing verifier, a wrong redirect and a reused code are all refused", async (t) => {
  const s = await start(t);
  const [main, work] = s.clients;
  const fresh = async (client = work) => {
    const { verifier, challenge } = pkce();
    const a = await authorize(s, client, { challenge });
    return { code: a.location.searchParams.get("code"), verifier };
  };

  let g = await fresh();
  const wrongSecret = await exchange(s, work, { code: g.code, code_verifier: g.verifier }, { secret: `${work.secret}x` });
  assert.equal(wrongSecret.status, 401);
  assert.equal(wrongSecret.json.error, "invalid_client");
  assert.equal(JSON.stringify(wrongSecret.json).includes(work.secret), false);

  g = await fresh();
  assert.equal((await exchange(s, work, { code: g.code, code_verifier: g.verifier }, { id: `${work.id}x` })).status, 401);

  // The secret of the other client is not this client's.
  g = await fresh();
  assert.equal((await exchange(s, work, { code: g.code, code_verifier: g.verifier }, { secret: main.secret })).status, 401);

  g = await fresh(work);
  const stolen = await exchange(s, main, { code: g.code, code_verifier: g.verifier });
  assert.equal(stolen.status, 400);
  assert.equal(stolen.json.error, "invalid_grant");

  g = await fresh();
  const bad = await exchange(s, work, { code: g.code, code_verifier: pkce().verifier });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, "invalid_grant");
  // A failed attempt burns the code: the right verifier does not redeem it afterwards.
  assert.equal((await exchange(s, work, { code: g.code, code_verifier: g.verifier })).status, 400);

  g = await fresh();
  const none = await exchange(s, work, { code: g.code });
  assert.equal(none.status, 400);
  assert.match(none.json.error_description, /verifier/i);

  g = await fresh();
  assert.equal((await exchange(s, work, { code: g.code, code_verifier: g.verifier, redirect_uri: "http://localhost:8773/oauth2callback" })).status, 400);

  g = await fresh();
  assert.equal((await exchange(s, work, { code: g.code, code_verifier: g.verifier })).status, 200);
  assert.equal((await exchange(s, work, { code: g.code, code_verifier: g.verifier })).status, 400, "a code is single use");

  assert.equal((await exchange(s, work, { code: "4/0Aunknown", code_verifier: pkce().verifier })).status, 400);
});

test("a code lives a minute, and an access token an hour", async (t) => {
  const s = await start(t, { accessTtlSeconds: 60 });
  const client = s.clients[0];
  const { verifier, challenge } = pkce();
  const a = await authorize(s, client, { challenge });
  s.tick(61_000);
  assert.equal((await exchange(s, client, { code: a.location.searchParams.get("code"), code_verifier: verifier })).status, 400);

  const r = await signIn(s, client, "main@example.test");
  const bearer = { authorization: `Bearer ${r.tokens.json.access_token}` };
  assert.equal((await s.call(API_HOST, "/oauth2/v2/userinfo", { headers: bearer })).status, 200);
  s.tick(61_000);
  assert.equal((await s.call(API_HOST, "/oauth2/v2/userinfo", { headers: bearer })).status, 401);
});

test("the consent page refuses what Google refuses: an unknown client or a redirect that is not a loopback address is a 400 page and never a redirect; PKCE and state are required", async (t) => {
  const s = await start(t);
  const client = s.clients[0];
  const { challenge } = pkce();

  const unknown = await authorize(s, { id: `${client.id}x` }, { challenge });
  assert.equal(unknown.res.status, 400);
  assert.equal(unknown.res.headers.location, undefined);

  for (const redirect of ["https://example.test/oauth2callback", "http://example.test:8772/oauth2callback", "http://localhost:8772/oauth2callback#frag", "not an address"]) {
    const r = await authorize(s, client, { challenge, redirect });
    assert.equal(r.res.status, 400, redirect);
    assert.equal(r.res.headers.location, undefined, redirect);
  }
  assert.equal((await authorize(s, client, { challenge, redirect: "http://127.0.0.1:9/cb" })).res.status, 302, "any port of a loopback name is a Desktop app's");

  const noChallenge = await authorize(s, client, { challenge: undefined });
  assert.equal(noChallenge.location.searchParams.get("error"), "invalid_request");
  const plain = await authorize(s, client, { challenge, extra: { code_challenge_method: "plain" } });
  assert.equal(plain.location.searchParams.get("error"), "invalid_request");
  const noState = await authorize(s, client, { challenge, state: "" });
  assert.equal(noState.location.searchParams.get("error"), "invalid_request");
  assert.equal(noState.location.searchParams.get("code"), null);

  assert.equal(redirectProblem("http://localhost:1/x"), null);
  assert.ok(redirectProblem("https://localhost/x"));
});

test("an API call without a token, or with one the stub did not issue, is a 401; what is not asked of Google is a 404 the log names", async (t) => {
  const s = await start(t);
  assert.equal((await s.call(API_HOST, "/oauth2/v2/userinfo")).status, 401);
  assert.equal((await s.call(API_HOST, "/calendar/v3/users/me/calendarList", { headers: { authorization: "Bearer ya29.notissued" } })).status, 401);
  const other = await s.call(API_HOST, "/gmail/v1/users/me/messages");
  assert.equal(other.status, 404);
  assert.ok(s.stub.entries.some((e) => e.kind === "other" && e.path === "/gmail/v1/users/me/messages"));
  await assert.rejects(s.call("example.test", "/token", { method: "POST", body: "" }), "a name the certificate does not carry is not answered");
});

test("the log and the answers hold no secret; the stub's own secrets file holds what it was handed, apart", async (t) => {
  const s = await start(t);
  const client = s.clients[1];
  const r = await signIn(s, client, "work@example.test");
  await s.call(TOKEN_HOST, "/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", client_id: client.id, client_secret: client.secret, refresh_token: r.tokens.json.refresh_token }).toString() });
  await s.call(API_HOST, "/oauth2/v2/userinfo", { headers: { authorization: `Bearer ${r.tokens.json.access_token}` } });

  const log = readFileSync(join(s.dir, "log.jsonl"), "utf8");
  for (const [what, value] of [["the client secret", client.secret], ["the code", r.code], ["the verifier", r.verifier], ["the state", r.a.state], ["the access token", r.tokens.json.access_token], ["the refresh token", r.tokens.json.refresh_token]]) {
    assert.equal(log.includes(value), false, `the log holds ${what}`);
  }
  const steps = s.stub.entries.filter((e) => e.kind === "google").map((e) => `${e.step}:${e.outcome ?? e.credential}`);
  assert.deepEqual(steps, ["authorize:ok", "token:ok", "token:ok", "userinfo:ok"]);
  assert.equal(s.stub.entries.find((e) => e.step === "token").pkce, "verified");
  assert.equal(s.stub.entries.find((e) => e.step === "token").client, "work", "the label, not the id");

  const seen = s.seen();
  const exchanged = seen.find((e) => e.kind === "exchange");
  assert.equal(exchanged.code, r.code);
  assert.equal(exchanged.verifier, r.verifier);
  assert.equal(exchanged.clientSecret, client.secret);
  assert.equal(seen.find((e) => e.kind === "authorize").state, r.a.state);
});
