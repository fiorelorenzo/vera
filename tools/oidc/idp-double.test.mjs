import assert from "node:assert/strict";
import { createHash, createPublicKey, createVerify } from "node:crypto";
import { after, before, test } from "node:test";
import { startIdpDouble } from "./idp-double.mjs";

const REDIRECT = "http://head.test/oauth/openid/callback";
const SECRET = `double-secret-${"s".repeat(20)}`;
const IDENTITIES = { ada: { sub: "sub-ada", email: "ada@acme.example.test", name: "Ada" }, odd: { sub: "sub-odd", email: "odd@acme.example.test", email_verified: false } };

let idp;
let metadata;
before(async () => {
  idp = await startIdpDouble({ clientId: "client-1", clientSecret: SECRET, redirectUris: [REDIRECT], identities: IDENTITIES });
  metadata = await (await fetch(`${idp.issuer}/.well-known/openid-configuration`)).json();
});
after(() => idp.close());

/** What the head's browser leg does: the authorization request as a person at the login page, returning the redirect's query. */
async function authorize(extra = {}) {
  const url = new URL(metadata.authorization_endpoint);
  for (const [key, value] of Object.entries({ client_id: "client-1", response_type: "code", redirect_uri: REDIRECT, state: "st-1", as: "ada", ...extra })) {
    if (value !== null) url.searchParams.set(key, value);
  }
  const res = await fetch(url, { redirect: "manual" });
  return { res, back: res.status === 302 ? new URL(res.headers.get("location")) : null };
}

const exchange = (code, { secret = SECRET, redirect = REDIRECT, verifier, basic = false } = {}) => {
  const form = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, ...(verifier ? { code_verifier: verifier } : {}) });
  const headers = { "content-type": "application/x-www-form-urlencoded" };
  if (basic) headers.authorization = `Basic ${Buffer.from(`client-1:${secret}`).toString("base64")}`;
  else {
    form.set("client_id", "client-1");
    form.set("client_secret", secret);
  }
  return fetch(metadata.token_endpoint, { method: "POST", headers, body: form });
};

test("a code exchange returns an ID token the published key verifies, and userinfo says the same person", async () => {
  const { back } = await authorize({ nonce: "n-1" });
  assert.equal(back.searchParams.get("state"), "st-1");
  assert.equal(back.searchParams.get("iss"), idp.issuer, "the response names the issuer, as the discovery document promises");
  const res = await exchange(back.searchParams.get("code"), { basic: true });
  assert.equal(res.status, 200);
  const tokens = await res.json();
  const [head, body, signature] = tokens.id_token.split(".");
  const { keys } = await (await fetch(metadata.jwks_uri)).json();
  assert.ok(createVerify("RSA-SHA256").update(`${head}.${body}`).verify(createPublicKey({ key: keys[0], format: "jwk" }), signature, "base64url"));
  const claims = JSON.parse(Buffer.from(body, "base64url"));
  assert.deepEqual([claims.iss, claims.aud, claims.sub, claims.email, claims.nonce], [idp.issuer, "client-1", "sub-ada", "ada@acme.example.test", "n-1"]);
  assert.ok(claims.exp > claims.iat);
  const info = await (await fetch(metadata.userinfo_endpoint, { headers: { authorization: `Bearer ${tokens.access_token}` } })).json();
  assert.deepEqual([info.sub, info.email, info.email_verified], ["sub-ada", "ada@acme.example.test", true]);
  assert.equal((await fetch(metadata.userinfo_endpoint, { headers: { authorization: "Bearer nope" } })).status, 401);
});

test("an identity whose provider says the address is unverified carries that claim", async () => {
  const { back } = await authorize({ as: "odd" });
  const tokens = await (await exchange(back.searchParams.get("code"))).json();
  const info = await (await fetch(metadata.userinfo_endpoint, { headers: { authorization: `Bearer ${tokens.access_token}` } })).json();
  assert.equal(info.email_verified, false);
});

test("a code works once, and only for the client, the secret and the redirect it was issued for", async () => {
  assert.equal((await exchange((await authorize()).back.searchParams.get("code"), { secret: `${SECRET}x` })).status, 401);
  const other = (await authorize()).back.searchParams.get("code");
  assert.equal((await exchange(other, { redirect: "http://elsewhere.test/cb" })).status, 400);
  const again = (await authorize()).back.searchParams.get("code");
  assert.equal((await exchange(again)).status, 200);
  assert.equal((await exchange(again)).status, 400);
});

test("an unregistered redirect address is never redirected to, and an unknown identity is told no", async () => {
  const stranger = await authorize({ redirect_uri: "http://elsewhere.test/cb" });
  assert.equal(stranger.res.status, 400);
  const nobody = await authorize({ as: "nobody" });
  assert.equal(nobody.back.searchParams.get("error"), "access_denied");
  assert.equal(nobody.back.searchParams.get("code"), null);
});

test("PKCE: a request that carried a challenge needs the verifier", async () => {
  const verifier = "v".repeat(48);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const request = { code_challenge: challenge, code_challenge_method: "S256" };
  assert.equal((await exchange((await authorize(request)).back.searchParams.get("code"), { verifier: "w".repeat(48) })).status, 400);
  assert.equal((await exchange((await authorize(request)).back.searchParams.get("code"))).status, 400);
  assert.equal((await exchange((await authorize(request)).back.searchParams.get("code"), { verifier })).status, 200);
});

test("a refresh token is renewed, as often as Entra would, and not at all for an account disabled at the provider", async () => {
  const refresh = (token) => fetch(metadata.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: "client-1", client_secret: SECRET }) });
  const { back } = await authorize();
  const first = await (await exchange(back.searchParams.get("code"))).json();
  const second = await refresh(first.refresh_token);
  assert.equal(second.status, 200);
  const renewed = await second.json();
  assert.equal((await refresh(first.refresh_token)).status, 200, "a used token is not revoked");
  IDENTITIES.ada.disabled = true;
  try {
    assert.equal((await refresh(renewed.refresh_token)).status, 400);
  } finally {
    delete IDENTITIES.ada.disabled;
  }
});
