import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSharePoint } from "./doctor-sharepoint.mjs";

const DIRECTORY = "11111111-2222-3333-4444-555555555555";
const tenant = { auth: { kind: "oidc", provider: "entra", tenantId: DIRECTORY }, documents: { sharepoint: { url: "https://acme.sharepoint.com" } } };

/** SharePoint's answer to a request without a token. */
const challenge = (header) => async () => new Response(null, { status: 401, headers: header ? { "www-authenticate": header } : {} });

test("no row to pass or fail without documents.sharepoint, and nothing is asked", async () => {
  const row = await checkSharePoint({ auth: tenant.auth }, () => assert.fail("fetched"));
  assert.equal(row.status, "skipped");
});

test("passes when the site names the directory of the sign-in, whatever its capitals", async () => {
  let asked;
  const row = await checkSharePoint(tenant, async (url, init) => {
    asked = [url, init.headers.authorization];
    return challenge(`Bearer realm="${DIRECTORY.toUpperCase()}",client_id="00000003-0000-0ff1-ce00-000000000000"`)();
  });
  assert.equal(row.status, "pass");
  assert.deepEqual(asked, ["https://acme.sharepoint.com/_vti_bin/client.svc", "Bearer"]);
});

test("fails when the site belongs to another directory", async () => {
  const row = await checkSharePoint(tenant, challenge('Bearer realm="99999999-2222-3333-4444-555555555555"'));
  assert.equal(row.status, "fail");
  assert.match(row.reason, /documents\.sharepoint\.url/);
});

test("skips, never fails, an answer that names no directory or a site that cannot be reached", async () => {
  assert.equal((await checkSharePoint(tenant, challenge(undefined))).status, "skipped");
  const down = await checkSharePoint(tenant, async () => {
    throw Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } });
  });
  assert.equal(down.status, "skipped");
  assert.match(down.reason, /ENOTFOUND/);
});
