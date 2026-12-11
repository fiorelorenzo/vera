// LOR-799: the syncs sign in to the head once and reuse the session, so a few applies in a row never reach the head's limit on sign-ins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_UA, MIN_LEFT_MS, expiryOf, headSession, headSessionFile } from "./head-session.mjs";

const BASE = "http://head.invalid";
const EMAIL = "sync@example.test";
const NOW = 1_800_000_000_000;

/** A token shaped like the head's (a JWT whose payload says when it expires), made now: nothing here is a real credential. */
const tokenExpiring = (at, tag = "a") => ["e30", Buffer.from(JSON.stringify({ exp: Math.floor(at / 1000), tag })).toString("base64url"), "x"].join(".");

/** A head that signs in `logins` times at most (the limit answers 429 after), and accepts the tokens in `accepted`. */
function head({ accepted = [], logins = Infinity, expiresIn = 15 * 60_000 } = {}) {
  const calls = [];
  let issued = 0;
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: init.method ?? "GET", ua: init.headers?.["user-agent"], auth: init.headers?.authorization });
    if (path === "/api/auth/login") {
      if (issued >= logins) return { ok: false, status: 429 };
      issued += 1;
      const token = tokenExpiring(NOW + expiresIn, `issued-${issued}`);
      accepted.push(token);
      return { ok: true, status: 200, json: async () => ({ token }) };
    }
    if (path === "/api/user") return { ok: accepted.includes(init.headers.authorization.replace("Bearer ", "")), status: 200 };
    throw new Error(`unexpected ${path}`);
  };
  return { fetchImpl, calls, logins: () => calls.filter((c) => c.path === "/api/auth/login").length };
}

const session = (over) => headSession({ base: BASE, email: EMAIL, password: "unused", now: () => NOW, ...over });
const dir = () => mkdtempSync(join(tmpdir(), "head-session-"));

test("the first process signs in and every later one, this run's or the next, uses that session", async () => {
  const d = dir();
  try {
    const file = headSessionFile(join(d, "librechat-login"));
    const h = head();
    const first = await session({ file, fetchImpl: h.fetchImpl });
    const second = await session({ file, fetchImpl: h.fetchImpl });
    const third = await session({ file, fetchImpl: h.fetchImpl });
    assert.equal(first.reused, false);
    assert.equal(second.reused && third.reused, true);
    assert.equal(second.token, first.token);
    assert.equal(h.logins(), 1, "three processes, one sign-in");
    assert.equal(statSync(file).mode & 0o777, 0o600, "the token is a credential: owner only");
    assert.ok(h.calls.every((c) => c.ua === BROWSER_UA), "the head refuses a client that does not look like a browser");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("a run that is refused sign-ins (429) still works while the session it saved holds", async () => {
  const d = dir();
  try {
    const file = headSessionFile(join(d, "librechat-login"));
    const h = head({ logins: 1 });
    await session({ file, fetchImpl: h.fetchImpl });
    for (let i = 0; i < 10; i += 1) await session({ file, fetchImpl: h.fetchImpl });
    assert.equal(h.logins(), 1);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("a session the head no longer accepts is replaced by a sign-in, not trusted", async () => {
  const d = dir();
  try {
    const file = headSessionFile(join(d, "librechat-login"));
    const old = tokenExpiring(NOW + 10 * 60_000, "old");
    writeFileSync(file, JSON.stringify({ base: BASE, email: EMAIL, token: old }));
    const h = head({ accepted: [] });
    const got = await session({ file, fetchImpl: h.fetchImpl });
    assert.equal(got.reused, false);
    assert.notEqual(got.token, old);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).token, got.token, "the new session is the one kept");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("a session with too little life left, another account's and another head's are not used", async () => {
  const d = dir();
  try {
    const file = headSessionFile(join(d, "librechat-login"));
    const cases = [
      { base: BASE, email: EMAIL, token: tokenExpiring(NOW + MIN_LEFT_MS - 1_000) },
      { base: BASE, email: "other@example.test", token: tokenExpiring(NOW + 10 * 60_000) },
      { base: "http://other-head.invalid", email: EMAIL, token: tokenExpiring(NOW + 10 * 60_000) },
      { base: BASE, email: EMAIL, token: "not-a-jwt" },
    ];
    for (const saved of cases) {
      writeFileSync(file, JSON.stringify(saved));
      const h = head({ accepted: [saved.token] });
      const got = await session({ file, fetchImpl: h.fetchImpl });
      assert.equal(got.reused, false, JSON.stringify({ ...saved, token: "..." }));
      assert.equal(h.logins(), 1);
    }
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("a sign-in the head refuses is the error, and nothing is saved", async () => {
  const d = dir();
  try {
    const file = headSessionFile(join(d, "librechat-login"));
    const h = head({ logins: 0 });
    await assert.rejects(session({ file, fetchImpl: h.fetchImpl }), /login failed: 429/);
    assert.throws(() => readFileSync(file), /ENOENT/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("a place the session cannot be kept in costs nothing but the next process's sign-in", async () => {
  const d = dir();
  try {
    writeFileSync(join(d, "a-file"), "");
    const h = head();
    const got = await session({ file: join(d, "a-file", "librechat-session"), fetchImpl: h.fetchImpl });
    assert.equal(got.reused, false);
    assert.equal(typeof got.token, "string");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("expiryOf reads a JWT's expiry and nothing else", () => {
  assert.equal(expiryOf(tokenExpiring(NOW)), NOW);
  assert.equal(expiryOf("not-a-jwt"), null);
  assert.equal(expiryOf(["e30", Buffer.from("{}").toString("base64url"), "x"].join(".")), null);
});
