// The erasure registry against what the product is made of: a service, a container, a volume or a part of a backup that holds something of a person and is
// not in the registry fails here. The head's database models are checked the same way by its own spec (`apps/librechat/api/server/services/__tests__/tenantErasure.spec.js`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { BACKUP_KEYS, COMPOSE_VOLUMES, DATA_PATHS } from "../install/backup/sources.mjs";
import { HOSTED_CONTAINERS, SERVICES } from "../install/service-spec.mjs";
import { ERASURE_SERVICES, STORES, covered, erasureTargets, storesOf } from "./registry.mjs";

const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const compose = parse(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });
const missing = (all, known) => all.filter((each) => !known.includes(each));

test("every service and container is in the registry", () => {
  const all = [...new Set([...Object.keys(SERVICES), ...Object.keys(HOSTED_CONTAINERS), ...Object.keys(compose.services)])];
  assert.deepEqual(missing(all, covered("services")), []);
});

test("every volume is in the registry; a socket's is no store", () => {
  const volumes = [...new Set([...Object.keys(compose.volumes), ...COMPOSE_VOLUMES.map((volume) => volume.name)])].filter((name) => !name.endsWith("-socket"));
  assert.deepEqual(missing(volumes, covered("volumes")), []);
});

test("every part of a backup is in the registry", () => {
  const parts = [
    ...BACKUP_KEYS.filter((key) => key !== "data"),
    ...DATA_PATHS.map((path) => `data/${path}`),
    ...COMPOSE_VOLUMES.map((volume) => `compose:${volume.name}`),
    "browser:*",
  ];
  assert.deepEqual(missing(parts, covered("backup")), []);
});

test("every store is answered for, and says why when something of it stays", () => {
  const owners = new Set(["head", "none", ...ERASURE_SERVICES, "self:routine-notify", "self:budget-guard"]);
  assert.equal(new Set(STORES.map((store) => store.id)).size, STORES.length);
  for (const store of STORES) {
    assert.ok(owners.has(store.by), `${store.id}: nobody answers as ${store.by}`);
    assert.ok(store.holds, `${store.id}: says nothing about what it holds`);
    if (store.how !== "erase" && store.how !== "pass-on") assert.ok(store.why, `${store.id}: something stays and no reason is given`);
  }
  for (const service of ERASURE_SERVICES) assert.ok(storesOf(service).length > 0, `${service} is asked and answers for nothing`);
});

test("every store a person is told about has its words, in every language", () => {
  const told = STORES.filter((store) => store.by === "head" || ERASURE_SERVICES.includes(store.by)).map((store) => `com_erase_store_${store.id}`);
  for (const language of ["en", "it"]) {
    const words = json(`../../apps/librechat/client/src/locales/${language}/translation.json`);
    assert.deepEqual(told.filter((key) => !words[key]), [], language);
  }
});

test("the head is told where each service the tenant runs erases, and no address for one it does not", () => {
  const all = erasureTargets({
    features: { memory: true, settings: true, artifacts: true },
    servers: [],
    settings: { port: 8328 },
  });
  assert.equal(all.services.settings, "http://127.0.0.1:8328/erase");
  assert.equal(all.services.workspace, undefined);
  assert.deepEqual(all.stores.head, storesOf("head"));
});
