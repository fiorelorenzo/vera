import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { artifactsDirFor } from "./artifacts-dir.mjs";

const DEFAULT_FOR_HOMEBASE = join(homedir(), ".local", "state", "assistant", "homebase", "artifacts");

test("artifactsDirFor: the environment outranks the tenant file, the tenant file outranks the default", () => {
  const tenant = { id: "homebase", artifacts: { dir: "/srv/from-tenant" } };
  assert.equal(artifactsDirFor(tenant, { ASSISTANT_ARTIFACTS_DIR: "/srv/from-env" }), "/srv/from-env");
  assert.equal(artifactsDirFor(tenant, {}), "/srv/from-tenant");
  assert.equal(artifactsDirFor({ id: "homebase", artifacts: {} }, {}), DEFAULT_FOR_HOMEBASE);
  assert.throws(() => artifactsDirFor(undefined, {}), /no tenant id/);
});

test("artifactsDirFor: a relative setting falls back to the default", () => {
  assert.equal(artifactsDirFor({ id: "homebase", artifacts: { dir: "relative/dir" } }, { ASSISTANT_ARTIFACTS_DIR: "also/relative" }), DEFAULT_FOR_HOMEBASE);
});

test("artifactsDirFor: a leading ~ in the tenant file expands to the home directory", () => {
  const got = artifactsDirFor({ artifacts: { dir: "~/x/artifacts" } }, {});
  assert.ok(got.startsWith("/") && got.endsWith("/x/artifacts") && !got.includes("~"));
});
