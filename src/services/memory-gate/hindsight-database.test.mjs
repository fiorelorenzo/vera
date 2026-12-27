import { test } from "node:test";
import assert from "node:assert/strict";
import { SYSTEM_CA, databaseEnv, databaseUrlOf, locationOf, parseDatabaseUrl } from "./hindsight-database.mjs";
import { hindsightEnv } from "./hindsight-compose.mjs";

/** Built at run time so the secret scan does not read a test value as a credential. */
const PASSWORD = ["p$w", "d@1"].join("");
const URL_OF = (password = PASSWORD) => `postgresql://app:${encodeURIComponent(password)}@DB.example.test:6432/memory?sslmode=require`;

test("a connection URL gives the client tools its parts, the password decoded, and names one place whoever signs in", () => {
  assert.deepEqual(databaseEnv(URL_OF()), { PGHOST: "DB.example.test", PGPORT: "6432", PGUSER: "app", PGPASSWORD: PASSWORD, PGDATABASE: "memory", PGSSLMODE: "require" });
  assert.deepEqual(databaseEnv("postgres://app@[fd00::5]/memory"), { PGHOST: "fd00::5", PGPORT: "5432", PGUSER: "app", PGPASSWORD: "", PGDATABASE: "memory" });
  assert.equal(locationOf(parseDatabaseUrl(URL_OF(), "X")), "db.example.test:6432/memory");
  assert.equal(locationOf(parseDatabaseUrl("postgresql://other:rotated@db.example.test:6432/memory", "X")), "db.example.test:6432/memory", "a rotated password or another user is the same memory");
});

test("a URL that cannot be used is refused by its name and never quoted: it holds a password", () => {
  const bad = [
    [`postgresql://app:${PASSWORD}`, /is not a URL|names no/],
    [`mysql://app:${encodeURIComponent(PASSWORD)}@db.example.test/memory`, /does not start with postgresql/],
    [`postgresql://app:${encodeURIComponent(PASSWORD)}@db.example.test`, /names no database/],
    [`postgresql://db.example.test/memory`, /names no user/],
    [`${URL_OF()}&channel_binding=require`, /parameter channel_binding/],
    [`postgresql://app:x@db.example.test/memory?sslmode=verify-ca`, /sslmode.*verify-full \(recommended.*require \(encrypted, but whoever answers is accepted\)/],
  ];
  for (const [url, why] of bad) {
    assert.throws(() => parseDatabaseUrl(url, "MEMORY_DB"), (err) => why.test(err.message) && err.message.includes("MEMORY_DB") && !err.message.includes(PASSWORD) && !err.message.includes(encodeURIComponent(PASSWORD)), url);
  }
});

test("the URL read back from hindsight.env is the one that went in, dollars and all", () => {
  const tenant = {
    features: { memory: true },
    memory: { database: { url: "MEMORY_DB" } },
    models: { providers: [{ id: "p", kind: "anthropic", models: [{ id: "m1" }] }], routing: { memoryAgent: "p/m1" } },
  };
  // A literal dollar (not percent-encoded) is legal in a URL's password, and compose would read it as a variable.
  for (const url of [URL_OF(), "postgresql://app:a$b@db.example.test/memory"]) {
    const text = hindsightEnv(tenant, { read: (ref) => (ref === "MEMORY_DB" ? url : "key") });
    assert.equal(databaseUrlOf(text), url);
  }
  assert.equal(databaseUrlOf("HINDSIGHT_API_LLM_MODEL=m1\n"), null, "the bundled database");
});

test("verify-full tells every client where the certificate authorities are; the weaker modes add nothing", () => {
  const tenant = {
    features: { memory: true },
    memory: { database: { url: "MEMORY_DB" } },
    models: { providers: [{ id: "p", kind: "anthropic", models: [{ id: "m1" }] }], routing: { memoryAgent: "p/m1" } },
  };
  const rendered = (mode) => hindsightEnv(tenant, { read: (ref) => (ref === "MEMORY_DB" ? `postgresql://app@db.example.test/memory?sslmode=${mode}` : "key") });
  assert.ok(rendered("verify-full").includes(`\nPGSSLROOTCERT=${SYSTEM_CA}\n`));
  assert.ok(!rendered("require").includes("PGSSLROOTCERT"));
  assert.equal(databaseEnv("postgresql://app@db.example.test/memory?sslmode=verify-full").PGSSLROOTCERT, "system");
});
