import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ecrLogin, ecrRegion } from "./ecr.mjs";
import { pullLogin } from "./login.mjs";
import { signV4 } from "../../services/secrets-broker/sts.mjs";

const REGISTRY = "123456789012.dkr.ecr.eu-central-1.amazonaws.com/vera";
const ROLE = { accessKeyId: "ASIAEXAMPLE", secretAccessKey: "role-secret", sessionToken: "role-session" };
const NOW = Date.parse("2026-12-22T10:00:00Z");

/** The metadata service and ECR's `GetAuthorizationToken`, which recomputes the signature of what it received, as AWS does. */
function aws({ role = ROLE, issued = () => "pw-1" } = {}) {
  return async (url, init = {}) => {
    const { host, pathname } = new URL(url);
    if (host === "169.254.169.254") {
      if (!role) return new Response("", { status: 404 });
      if (pathname === "/latest/api/token") return new Response("imds");
      if (pathname.endsWith("/security-credentials/")) return new Response("vera-host");
      return Response.json({ AccessKeyId: role.accessKeyId, SecretAccessKey: role.secretAccessKey, Token: role.sessionToken, Expiration: new Date(Date.now() + 3_600_000).toISOString() });
    }
    assert.equal(host, "api.ecr.eu-central-1.amazonaws.com");
    assert.equal(init.headers["x-amz-target"], "AmazonEC2ContainerRegistry_V20150921.GetAuthorizationToken");
    const again = signV4({ method: "POST", host, headers: { "content-type": init.headers["content-type"], "x-amz-target": init.headers["x-amz-target"] }, body: init.body, region: "eu-central-1", service: "ecr", ...ROLE, date: new Date(NOW) });
    if (again.headers.authorization !== init.headers.authorization) return Response.json({ __type: "InvalidSignatureException" }, { status: 403 });
    return Response.json({ authorizationData: [{ authorizationToken: Buffer.from(`AWS:${issued()}`).toString("base64") }] });
  };
}

test("only an ECR address has a region", () => {
  assert.equal(ecrRegion(REGISTRY), "eu-central-1");
  assert.equal(ecrRegion("123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn"), "cn-north-1");
  assert.equal(ecrRegion("ghcr.io/owner"), null);
  assert.equal(ecrRegion("evil.example/123456789012.dkr.ecr.eu-central-1.amazonaws.com"), null);
});

test("a token is asked of ECR with the instance role's credentials, signed for the ecr service", async () => {
  assert.deepEqual(await ecrLogin({ registry: REGISTRY, fetch: aws(), now: () => NOW, credentials: async () => ROLE }), { user: "AWS", token: "pw-1" });
  await assert.rejects(ecrLogin({ registry: REGISTRY, fetch: aws(), now: () => NOW, credentials: async () => ({ ...ROLE, secretAccessKey: "other" }) }), /gave no token \(403 InvalidSignatureException\)/);
});

test("on ECR the role's fresh token is used and not the kept one that has ended; a given login wins, and a host with no role keeps to the kept one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ecr-"));
  try {
    writeFileSync(join(dir, "registry-login"), "user: AWS\ntoken: yesterdays\n");
    let n = 0;
    const fetch = (url, init) => aws({ issued: () => `fresh-${++n}` })(url, init);
    const real = Date.now;
    Date.now = () => NOW;
    try {
      assert.deepEqual(await pullLogin({ registry: REGISTRY, credentialDir: dir, env: {}, fetch }), { user: "AWS", token: "fresh-1" });
      assert.equal((await pullLogin({ registry: REGISTRY, credentialDir: dir, env: {}, fetch })).token, "fresh-2", "asked again at each pull");
    } finally {
      Date.now = real;
    }
    assert.equal((await pullLogin({ registry: REGISTRY, credentialDir: dir, env: { VERA_REGISTRY_USER: "AWS", VERA_REGISTRY_TOKEN: "given" }, fetch })).token, "given");
    const logged = [];
    assert.equal((await pullLogin({ registry: REGISTRY, credentialDir: dir, env: {}, fetch: async () => new Response("", { status: 500 }), log: (line) => logged.push(line) })).token, "yesterdays");
    assert.match(logged.join("\n"), /no fresh ECR token, using the stored login: /);
    assert.equal((await pullLogin({ registry: "ghcr.io/owner", credentialDir: dir, env: {}, fetch })).token, "yesterdays");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
