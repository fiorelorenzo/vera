#!/usr/bin/env node
// `node tools/oidc-proof.mjs [--base <image>] [--api-port <n>] [--break session-secret|password-override] [--keep]`: company sign-in proved against a fake identity
// provider, end to end, on the head the product ships (docs/administer/sign-in.md, "Proving it"). The nightly's `image` lane runs it after `boot` and `det`.
//
// The boot job turns email login on precisely to avoid the OpenID path, and `render-env.test.mjs` only reads rendered text, so until this job nobody had signed anyone in
// through a provider. It boots the head with the honest company sign-in render (`tools/oidc-stack.mjs`), the provider double standing where a company's provider
// would, and plays a person's browser with plain HTTP: the sign-in button's address, the provider's "login page" (one query parameter picks who signs in), the head's
// callback, the cookies it sets, and the account it made. The head's OpenID strategy does all the rest, which is the point: discovery, state, the code exchange,
// the ID token's signature, issuer and audience, the userinfo call, `allowedDomains`, the roster, the ended-access mark.
//
// What it asserts, on the head's own answers and its own account records (read the way `veractl auth` reads them, `docker exec` into the head):
//   - the head offers the provider's button and no password form (`/api/config`);
//   - the owner and a listed person sign in; each gets an account of the provider's, claimed by their `sub`;
//   - an address the roster does not list is turned back with the roster's message and nothing is created; an address on no allowed domain and one the provider
//     says is unverified are turned back with the generic one;
//   - a person whose access an administrator ended is refused at their next sign-in, with the generic message, and so is one who never signed in before it was ended;
//   - the provider changing a person's address keeps their account (and so their data), and the head takes the new address;
//   - the sync account works through the password route the render leaves open for it, and a person has no password to use there.
//
// `--break` damages the render the way the card names (the session secret not written, the password override not written): the job must then FAIL, which is how the
// proof shows it proves something. It exits 0 on a pass, 1 on a failure, and for a break 0 only when the proof failed.
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { realExec } from "../src/install/cli.mjs";
import { signIn } from "../src/install/admin.mjs";
import { ensureSyncAccount, inspectAccount, loginFileOf, readLogin, syncAccountEmail } from "../src/install/oidc-accounts.mjs";
import { BROWSER_UA } from "../src/tenant/head-session.mjs";
import { defaultBaseImage } from "../deploy/fork/base-image.mjs";
import { BootFailure, log } from "./ci-boot.mjs";
import { BREAKS, OIDC_API_PORT, startOidcStack } from "./oidc-stack.mjs";
import { IDENTITIES } from "./oidc/identities.mjs";

/** What the head tells a person the roster turned away (`JOIN_NOT_LISTED`, `com_auth_error_not_listed` in the fork's client). */
export const NOT_LISTED_CODE = "JOIN_NOT_LISTED";

/** One request, with the cookies a browser would keep for the origin. `ca` is the one authority an https address is trusted under. */
export class Browser {
  constructor({ ca } = {}) {
    this.ca = ca;
    this.cookies = new Map(); // origin -> Map(name -> value)
  }

  cookieHeader(url) {
    const jar = this.cookies.get(url.origin);
    return jar && jar.size ? [...jar].map(([name, value]) => `${name}=${value}`).join("; ") : undefined;
  }

  remember(url, setCookies) {
    const jar = this.cookies.get(url.origin) ?? new Map();
    for (const line of setCookies) {
      const [pair, ...attributes] = line.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attributes.some((attr) => /^\s*max-age=0\s*$/i.test(attr)) || attributes.some((attr) => /^\s*expires=/i.test(attr) && new Date(attr.split("=")[1]).getTime() < Date.now());
      if (expired || value === "") jar.delete(name);
      else jar.set(name, value);
    }
    this.cookies.set(url.origin, jar);
  }

  cookie(origin, name) {
    return this.cookies.get(origin)?.get(name);
  }

  /** A request that follows no redirect: the proof reads each hop. Resolves `{ status, location, body, headers }`. */
  send(address, { method = "GET", headers = {}, body } = {}) {
    const url = new URL(address);
    const options = { method, headers: { "user-agent": BROWSER_UA, ...headers }, ...(url.protocol === "https:" ? { ca: this.ca } : {}) };
    const cookie = this.cookieHeader(url);
    if (cookie) options.headers.cookie = cookie;
    return new Promise((resolve, reject) => {
      const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, options, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          this.remember(url, res.headers["set-cookie"] ?? []);
          resolve({ status: res.statusCode, location: res.headers.location ? new URL(res.headers.location, url).href : undefined, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers });
        });
      });
      req.setTimeout(20_000, () => req.destroy(new Error(`${method} ${address} did not answer in 20s`)));
      req.on("error", reject);
      req.end(body);
    });
  }

  async json(address, options) {
    const res = await this.send(address, options);
    let body = null;
    try {
      body = JSON.parse(res.body);
    } catch {
      /* not json: the caller reads `res.body` */
    }
    return { ...res, json: body };
  }
}

/**
 * A person pressing "Sign in with ..." and signing in at the provider as `as` (one of `IDENTITIES`). Returns what the head did with them:
 * `{ signedIn: true, user, token, browser }`, or `{ signedIn: false, error, code, browser }` for a refusal, which the head words as a redirect to its login page.
 */
export async function signInThroughProvider({ origin, issuer, ca }, as) {
  const browser = new Browser({ ca });
  const button = await browser.send(`${origin}/oauth/openid`);
  assert.equal(button.status, 302, `the sign-in button answered ${button.status}, not a redirect to the provider: ${button.body.slice(0, 200)}`);
  assert.ok(button.location.startsWith(`${issuer}/authorize?`), `the button sent the person to ${button.location}, not the provider's authorization endpoint`);
  const loginPage = new URL(button.location);
  loginPage.searchParams.set("as", as);
  const atProvider = await browser.send(loginPage.href);
  assert.equal(atProvider.status, 302, `the provider answered ${atProvider.status} to the authorization request: ${atProvider.body.slice(0, 200)}`);
  const callback = new URL(atProvider.location);
  assert.ok(callback.href.startsWith(`${origin}/oauth/openid/callback?`), `the provider sent the person to ${callback.href}, not the head's callback`);
  assert.equal(callback.searchParams.get("error"), null, `the provider refused: ${callback.searchParams.get("error_description") ?? callback.searchParams.get("error")}`);
  const back = await browser.send(callback.href);
  assert.equal(back.status, 302, `the head's callback answered ${back.status}, not a redirect: ${back.body.slice(0, 200)}`);
  const landed = new URL(back.location);
  if (landed.pathname === "/login") {
    return { signedIn: false, error: landed.searchParams.get("error"), code: landed.searchParams.get("code"), browser };
  }
  assert.ok(browser.cookie(origin, "refreshToken"), `the head redirected to ${back.location} but set no session`);
  // What the head's own client does on load: trade the refresh cookie for a token, then read the account.
  const refreshed = await browser.json(`${origin}/api/auth/refresh`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(refreshed.status, 200, `the session did not refresh: ${refreshed.body.slice(0, 200)}`);
  const token = refreshed.json.token;
  const account = await browser.json(`${origin}/api/user`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(account.status, 200, `/api/user answered ${account.status}`);
  return { signedIn: true, user: account.json, token, browser };
}

function scenarios(stack, { docker }) {
  const where = { origin: stack.origin, issuer: stack.issuer, ca: stack.ca };
  const held = (email) => inspectAccount({ container: stack.container, docker, email });
  const signedIn = {}; // by identity: who signed in, for the scenarios that follow
  const anon = () => new Browser();

  const generic = (result, why) => {
    assert.equal(result.signedIn, false, `${why}: the head signed them in`);
    assert.equal(result.error, "auth_failed", `${why}: the refusal was ${result.error}`);
    assert.equal(result.code, null, `${why}: the refusal carried the code ${result.code}, which is the roster's message, not the generic one`);
  };

  return [
    ["the head offers the provider's button and no password form", async () => {
      const config = (await anon().json(`${stack.origin}/api/config`)).json;
      assert.equal(config.openidLoginEnabled, true, "the head did not configure OpenID: is OPENID_SESSION_SECRET rendered?");
      assert.equal(config.emailLoginEnabled, false, "the head shows the password form: the render must say ALLOW_EMAIL_LOGIN=false");
      assert.equal(config.openidLabel, "Sign in with your company account");
    }],
    ["the owner signs in and has an account of the provider's", async () => {
      const result = await signInThroughProvider(where, "owner");
      assert.equal(result.signedIn, true, `the owner was refused: ${result.error} ${result.code ?? ""}`);
      assert.equal(result.user.email, IDENTITIES.owner.email);
      assert.equal(result.user.provider, "openid");
      signedIn.owner = result;
      const account = await held(IDENTITIES.owner.email);
      assert.deepEqual([account.found, account.provider, account.claimed], [true, "openid", true]);
    }],
    ["a listed person signs in and has an account of the provider's", async () => {
      const result = await signInThroughProvider(where, "ada");
      assert.equal(result.signedIn, true, `a listed person was refused: ${result.error} ${result.code ?? ""}`);
      assert.equal(result.user.email, IDENTITIES.ada.email);
      assert.equal(result.user.provider, "openid");
      signedIn.ada = result;
      const account = await held(IDENTITIES.ada.email);
      assert.deepEqual([account.found, account.provider, account.claimed, account.id], [true, "openid", true, result.user.id]);
    }],
    ["an address of the domain that no role lists is turned back with the roster's message, and nothing is made", async () => {
      const result = await signInThroughProvider(where, "mallory");
      assert.equal(result.signedIn, false, "an unlisted address was signed in");
      assert.equal(result.error, "auth_failed");
      assert.equal(result.code, NOT_LISTED_CODE, "the head did not say the address is not on the list");
      assert.equal((await held(IDENTITIES.mallory.email)).found, false, "an account was made for an unlisted address");
    }],
    ["an address on no allowed domain is turned back with the generic message, and nothing is made", async () => {
      generic(await signInThroughProvider(where, "zed"), "an outside address");
      assert.equal((await held(IDENTITIES.zed.email)).found, false);
    }],
    ["an address the provider says is unverified is turned back with the generic message", async () => {
      generic(await signInThroughProvider(where, "unverified"), "an unverified address");
      assert.equal((await held(IDENTITIES.unverified.email)).found, false, "an account was made for an unverified address");
    }],
    ["the owner ends a signed-in person's access: their next sign-in is refused with the generic message and their session stops", async () => {
      const first = await signInThroughProvider(where, "bob");
      assert.equal(first.signedIn, true, `a listed person was refused: ${first.error} ${first.code ?? ""}`);
      const ended = await signedIn.owner.browser.json(`${stack.origin}/api/tenant/people/end-access`, {
        method: "POST",
        headers: { authorization: `Bearer ${signedIn.owner.token}`, "content-type": "application/json" },
        body: JSON.stringify({ email: IDENTITIES.bob.email }),
      });
      assert.equal(ended.status, 200, `ending access answered ${ended.status}: ${ended.body.slice(0, 200)}`);
      assert.equal(ended.json.ended, true);
      generic(await signInThroughProvider(where, "bob"), "a person whose access was ended");
      const still = await anon().send(`${stack.origin}/api/user`, { headers: { authorization: `Bearer ${first.token}` } });
      assert.ok([401, 403].includes(still.status), `the ended person's token still answered ${still.status}`);
    }],
    ["an address whose access was ended before it ever signed in is refused at its first sign-in, and nothing is made", async () => {
      const ended = await signedIn.owner.browser.json(`${stack.origin}/api/tenant/people/end-access`, {
        method: "POST",
        headers: { authorization: `Bearer ${signedIn.owner.token}`, "content-type": "application/json" },
        body: JSON.stringify({ email: IDENTITIES.eve.email }),
      });
      assert.equal(ended.status, 200, `ending access answered ${ended.status}: ${ended.body.slice(0, 200)}`);
      generic(await signInThroughProvider(where, "eve"), "an address whose access was ended before it signed in");
      assert.equal((await held(IDENTITIES.eve.email)).found, false, "an account was made for an ended address");
    }],
    ["the provider changing a person's address keeps their account, and the head takes the new address", async () => {
      const moved = await signInThroughProvider(where, "ada-moved");
      assert.equal(moved.signedIn, true, `the person was refused under their new address: ${moved.error} ${moved.code ?? ""}`);
      assert.equal(moved.user.id, signedIn.ada.user.id, "the head made a second account instead of finding the person's own by their sub: their data would be left behind");
      assert.equal(moved.user.email, IDENTITIES["ada-moved"].email, "the head did not take the address the provider now says");
      assert.equal((await held(IDENTITIES["ada-moved"].email)).id, signedIn.ada.user.id);
    }],
    ["the sync account signs in through the password route the render leaves open, and a person has no password to use there", async () => {
      const made = await ensureSyncAccount({ tenant: stack.tenant, credentialDir: stack.credentialDir, container: stack.container, docker });
      const login = readLogin(loginFileOf(stack.credentialDir));
      assert.equal(login?.email, syncAccountEmail(stack.tenant));
      const session = await signIn({ base: stack.origin, email: made.email, password: login.pass });
      assert.equal(session.ok, true, `the sync account could not sign in (${session.status}): is ALLOW_EMAIL_LOGIN_OVERRIDE rendered?`);
      assert.equal(session.user.email, made.email);
      // A person who signs in through the provider has no password, so the route is closed to them whatever they type.
      for (const email of [IDENTITIES.ada.email, IDENTITIES["ada-moved"].email, IDENTITIES.owner.email]) {
        const attempt = await signIn({ base: stack.origin, email, password: login.pass });
        assert.equal(attempt.ok, false, `${email} signed in with a password`);
      }
    }],
  ];
}

/** Runs every scenario against the stack, each reported; a scenario that depends on one that failed fails with its own message. */
export async function runScenarios(stack) {
  const docker = (args, input) => realExec("docker", args, { input });
  const results = [];
  for (const [name, run] of scenarios(stack, { docker })) {
    try {
      await run();
      results.push({ name, ok: true });
      console.log(`  ok   ${name}`);
    } catch (error) {
      results.push({ name, ok: false, error });
      console.log(`  FAIL ${name}\n       ${String(error?.message ?? error).split("\n").join("\n       ")}`);
    }
  }
  return results;
}

export function parseArgs(argv) {
  const usage = "usage: node tools/oidc-proof.mjs [--base <image>] [--api-port <n>] [--break session-secret|password-override] [--keep]";
  const flags = { base: undefined, apiPort: OIDC_API_PORT, break: undefined, keep: false };
  for (let i = 0; i < argv.length; i += 1) {
    switch (argv[i]) {
      case "--base":
        flags.base = argv[++i];
        break;
      case "--api-port":
        flags.apiPort = Number(argv[++i]);
        break;
      case "--break":
        flags.break = argv[++i];
        break;
      case "--keep":
        flags.keep = true;
        break;
      default:
        throw new Error(`unknown argument "${argv[i]}"\n${usage}`);
    }
  }
  if (!Number.isInteger(flags.apiPort) || flags.apiPort < 1024 || flags.apiPort > 65535) throw new Error(`--api-port is not a port\n${usage}`);
  if (flags.break !== undefined && !(flags.break in BREAKS)) throw new Error(`--break accepts ${Object.keys(BREAKS).join(" or ")}, got "${flags.break}"\n${usage}`);
  return flags;
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const stack = await startOidcStack({ base: flags.base ?? defaultBaseImage(), apiPort: flags.apiPort, breakWhat: flags.break, keep: flags.keep });
  let results;
  try {
    log(`signing people in through the provider double${flags.break ? ` (--break ${flags.break}: ${BREAKS[flags.break]})` : ""}`);
    results = await runScenarios(stack);
    if (results.some((r) => !r.ok)) stack.logs();
  } finally {
    stack.stop();
  }
  const failed = results.filter((r) => !r.ok);
  if (flags.break) {
    if (failed.length === 0) throw new BootFailure(`--break ${flags.break} (${BREAKS[flags.break]}) and the proof still passed: it proves nothing about that`);
    log(`--break ${flags.break}: the proof failed as it must (${failed.length} of ${results.length} scenarios)`);
    return;
  }
  if (failed.length) throw new BootFailure(`${failed.length} of ${results.length} company sign-in scenarios failed`);
  log(`company sign-in proved: ${results.length} scenarios`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`[boot] FAIL: ${err.message}`);
    process.exit(1);
  });
}
