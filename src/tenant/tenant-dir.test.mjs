// Which tenant a process serves comes from its environment, never from a default: no tenant is an
// error raised when one is needed, and the files that follow from it sit under install-time dirs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { librechatConfigFile, librechatLoginFile, serverTokenFile, tenantDir, tenantId } from "./tenant-dir.mjs";

test("no tenant configured is an error, ASSISTANT_TENANT_DIR wins over ASSISTANT_TENANT", () => {
  assert.throws(() => tenantDir({}), /no tenant configured/);
  assert.throws(() => tenantId({}), /no tenant configured/);
  assert.equal(tenantDir({ ASSISTANT_TENANT_DIR: "/srv/assistant/tenants/homebase", ASSISTANT_TENANT: "acme" }), "/srv/assistant/tenants/homebase");
  assert.equal(tenantDir({ ASSISTANT_TENANTS_ROOT: "/srv/assistant/tenants", ASSISTANT_TENANT: "acme" }), "/srv/assistant/tenants/acme");
});

test("the tenant id is ASSISTANT_TENANT, else the name of its directory", () => {
  assert.equal(tenantId({ ASSISTANT_TENANT: "acme" }), "acme");
  assert.equal(tenantId({ ASSISTANT_TENANT_DIR: "/srv/assistant/tenants/homebase" }), "homebase");
});

test("the login file and the rendered config default under the install's dirs, an env var overrides, and the id is read lazily", () => {
  const env = { ASSISTANT_CLIENTS_DIR: "/srv/credentials" };
  assert.equal(librechatLoginFile("homebase", env), "/srv/credentials/homebase/librechat-login");
  assert.equal(librechatLoginFile(() => assert.fail("not needed"), { LIBRECHAT_CREDS: "/x/login" }), "/x/login");
  assert.equal(librechatConfigFile(() => assert.fail("not needed"), { LIBRECHAT_CONFIG: "/x/librechat.yaml" }), "/x/librechat.yaml");
  assert.match(librechatConfigFile("homebase", {}), /[\\/]\.local[\\/]state[\\/]assistant[\\/]homebase[\\/]librechat\.yaml$/);
});

test("a server's token file is its env var, else the file the tenant's credential names under the clients dir", () => {
  const root = mkdtempSync(join(tmpdir(), "tenant-dir-"));
  try {
    assert.equal(serverTokenFile("WATCH_API_KEY", "WATCH_TOKEN_FILE", { WATCH_TOKEN_FILE: "/x/watch.token" }), "/x/watch.token");
    assert.throws(() => serverTokenFile("WATCH_API_KEY", "WATCH_TOKEN_FILE", {}), /no tenant configured/);
    const dir = join(root, "homebase");
    mkdirSync(dir);
    copyFileSync(join(dirname(fileURLToPath(import.meta.url)), "tenant.homebase.fixture.yaml"), join(dir, "tenant.yaml"));
    const env = { ASSISTANT_TENANT_DIR: dir, ASSISTANT_CLIENTS_DIR: join(root, "credentials") };
    assert.equal(serverTokenFile("WATCH_API_KEY", "WATCH_TOKEN_FILE", env), join(root, "credentials", "homebase", "watch.token"));
    assert.throws(() => serverTokenFile("NO_SUCH_KEY", "NO_SUCH_FILE", env), /NO_SUCH_FILE/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

