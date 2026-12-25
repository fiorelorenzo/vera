// The erasure registry against what the product is made of: a service, a container, a volume, a part of a backup, a database model or collection, or a
// state file of a service that is not in the registry fails here. Models, collections and state files are read from the sources, so one added anywhere
// fails until somebody says who erases it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { parse } from "yaml";
import { BACKUP_KEYS, COMPOSE_VOLUMES, DATA_PATHS } from "../install/backup/sources.mjs";
import { HOSTED_CONTAINERS, SERVICES } from "../install/service-spec.mjs";
import { ERASURE_SERVICES, STORES, covered, erasureTargets, storesOf } from "./registry.mjs";

const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const compose = parse(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });
const missing = (all, known) => all.filter((each) => !known.includes(each));
const repo = fileURLToPath(new URL("../..", import.meta.url));

/** Every source file under `dir`, tests, fixtures and built output aside. */
function sources(dir) {
  const skip = /node_modules|\/dist(\/|$)|__tests__|__mocks__|[.-](spec|test|fixture)\.[cm]?[jt]sx?$|test-support|\.d\.ts$|dry-run|\/tenant\/harness\.ts$|\/test\//;
  return readdirSync(join(repo, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (skip.test(path)) return [];
    if (entry.isDirectory()) return sources(path);
    return /\.[cm]?[jt]s$/.test(entry.name) ? [path] : [];
  });
}

/** Each first group of each of `patterns` in the sources under `dirs`, with where it was found. */
function named(dirs, patterns) {
  const found = new Map();
  for (const path of dirs.flatMap(sources)) {
    const text = readFileSync(join(repo, path), "utf8");
    for (const pattern of patterns) for (const match of text.matchAll(pattern)) found.set(match[1], path);
  }
  return found;
}
const unlisted = (found, known) => [...found].filter(([name]) => !known.includes(name)).map(([name, path]) => `${name} (${path})`);

const HEAD = ["apps/librechat/api", "apps/librechat/packages/api/src", "apps/librechat/packages/data-schemas/src"];

test("every database model of the head and its packages is in the registry", () => {
  const models = named(HEAD, [/\b(?:mongoose|connection|conn|db|database)\.model(?:<[^()]{0,200}?>)?\(\s*["']([A-Za-z]+)["']\s*,/g]);
  assert.ok(models.has("User") && models.has("VeraSession"), "the scan finds no models");
  assert.deepEqual(unlisted(models, covered("models")), []);
});

test("every database collection named in a source is in the registry", () => {
  const collections = named(HEAD, [/(?:\.collection\(|COLLECTION(?:_NAME)?\s*=\s*|[Cc]ollection(?:Name)?\s*[=:]\s*)["']([A-Za-z_]+)["']/g]);
  assert.ok(collections.has("quickprompts"), "the scan finds no collections");
  assert.deepEqual(unlisted(collections, covered("collections")), []);
});

test("every file and folder a service keeps state in is in the registry", () => {
  const files = named(
    ["src/services", "src/shared", "src/providers", "src/secrets", "src/browsers"],
    [/["'`/]([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:json|jsonl|sealed|log))["'`]/g, /join\((?:stateDir|STATE_DIR|stateRoot|cleanupDir|scratchDir|state|settingsDir)(?:\(\))?,\s*"([^"]+)"/g],
  );
  assert.ok(files.has("watch.json") && files.has("proposals"), "the scan finds no state files");
  // The tenant's own file and the packages' manifests are no state of a service.
  assert.deepEqual(unlisted(files, [...covered("state"), "tenant.yaml", "package.json"]), []);
});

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
