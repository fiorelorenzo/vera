// The erasure registry against what the product is made of: a service, a container, a volume, a part of a backup, a database model or collection, or a
// state file of a service that is not in the registry fails here. Models, collections and state files are read from the sources, so one added anywhere
// fails until somebody says who erases it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parse } from "yaml";
import { BACKUP_KEYS, COMPOSE_VOLUMES, DATA_PATHS } from "../install/backup/sources.mjs";
import { HOSTED_CONTAINERS, SERVICES } from "../install/service-spec.mjs";
import { INSTALLATION, PERSON, SHARED, TEAM } from "./owners.mjs";
import { ERASURE_SERVICES, STORES, covered, erasureTargets, exportTargets, exporterOf, storesOf } from "./registry.mjs";
import { artifactsExporters } from "../services/artifacts/export.mjs";
import { codeExporters } from "../services/code/export.mjs";
import { escalationExporters } from "../services/escalation/export.mjs";
import { memoryExporters } from "../services/memory-gate/export.mjs";
import { pagesExporters } from "../services/pages/export.mjs";
import { planningExporters } from "../services/planning/export.mjs";
import { projectsExporters } from "../services/projects/export.mjs";
import { settingsExporters } from "../services/settings/export.mjs";
import { skillsExporters } from "../services/skills/export.mjs";
import { watchExporters } from "../services/watch/export.mjs";
import { workspaceExporters } from "../services/workspace/export.mjs";

const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const compose = parse(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });
const missing = (all, known) => all.filter((each) => !known.includes(each));
const repo = fileURLToPath(new URL("../..", import.meta.url));

/** Every source file under `dir`, tests, fixtures and built output aside; an `export.mjs` names the files of a person's export, which no service keeps. */
function sources(dir) {
  const skip = /node_modules|\/dist(\/|$)|__tests__|__mocks__|[.-](spec|test|fixture)\.[cm]?[jt]sx?$|test-support|\.d\.ts$|dry-run|\/tenant\/harness\.ts$|\/test\/|\/export\.mjs$/;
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
  // `mongoose.model('X', …)` and a helper named `model('X', …)` (`outside/store.js`).
  const models = named(HEAD, [/(?:\b(?:mongoose|connection|conn|db|database)\.|(?<![.\w]))model(?:<[^()]{0,200}?>)?\(\s*["']([A-Z][A-Za-z]+)["']\s*,/g]);
  assert.ok(models.has("User") && models.has("VeraSession") && models.has("TenantOutsideState"), "the scan finds no models");
  assert.deepEqual(unlisted(models, covered("models")), []);
});

test("every database collection named in a source is in the registry", () => {
  const collections = named(HEAD, [/(?:\.collection\(|COLLECTION(?:_NAME)?\s*=\s*|[Cc]ollection(?:Name)?\s*[=:]\s*)["']([A-Za-z_]+)["']/g]);
  // A name given to `collection()` as a constant of the same file.
  for (const path of HEAD.flatMap(sources)) {
    const text = readFileSync(join(repo, path), "utf8");
    for (const [, constant] of text.matchAll(/\b(?:collection|raw)\(\s*([A-Z][A-Z_]+)\s*\)/g)) {
      const value = new RegExp(`\\bconst ${constant}\\b[^=\\n]*=\\s*["']([A-Za-z_]+)["']`).exec(text);
      if (value) collections.set(value[1], path);
    }
  }
  assert.ok(collections.has("quickprompts") && collections.has("tenanterasedaccounts"), "the scan finds no collections");
  assert.deepEqual(unlisted(collections, covered("collections")), []);
});

const STATE_FILES = [/["'`/]([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:json|jsonl|sealed|log))["'`]/g, /join\((?:stateDir|STATE_DIR|stateRoot|cleanupDir|scratchDir|state|settingsDir)(?:\(\))?,\s*"([^"]+)"/g];
/** A folder or file kept beside another one: `join(dirname(…), "sent-tags")`. */
const BESIDE = /join\((?:path\.)?dirname\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\),\s*"([A-Za-z0-9_.-]+[A-Za-z0-9_-])"\)/g;
/** What the patterns catch that no service keeps: the way to other places, and modules. */
const NOT_STATE = (name) => ["data", "home"].includes(name) || name.endsWith(".mjs");

/** Files a service only reads, another one's to keep: `<service>/<file>`. */
const READS = ["code/manifest.json", "escalation/artifact.json", "settings/artifact.json", "settings/board.json", "settings/pages.json", "settings/watch.json", "settings/state.json", "settings/draft.json"];
/** Folders of `src/services` that are no service, and the store that answers for what their code keeps. */
const LIBRARIES = { notify: "devices" };

test("every file the head writes beside its database is in the registry", () => {
  const files = named(["apps/librechat/api/server"], [/\bjoin\(\s*(?:[A-Z_]*DIR|[A-Za-z]*[Pp]ush[A-Za-z]*Dir)(?:\(\))?,\s*["']([A-Za-z0-9_.-]+)["']/g]);
  assert.ok(files.has("subscriptions.json") && files.has("sent-tags"), "the scan finds no head files");
  assert.deepEqual(unlisted(files, covered("state")), []);
});

// A file's name alone says nothing of whose it is: two services each keep a `state.json`, and one store listing the name once hid the other's.
test("what a service keeps is listed under a store that names that service", () => {
  const unheld = [];
  /** A name no store of a person's records lists is the installation's wherever it is; any other has to be said for the service. */
  const personal = (name) => STORES.some((store) => store.by !== "none" && store.state?.includes(name));
  for (const service of readdirSync(join(repo, "src/services"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)) {
    for (const [name, path] of named([`src/services/${service}`], [...STATE_FILES, BESIDE])) {
      if (NOT_STATE(name) || READS.includes(`${service}/${name}`)) continue;
      const holds = (store) => (store.state ?? []).includes(name) && (store.id === LIBRARIES[service] || store.services?.includes(service) || store.by === service || store.by === `self:${service}` || (store.by === "none" && !personal(name)));
      if (!STORES.some(holds)) unheld.push(`${service}/${name} (${path})`);
    }
  }
  assert.deepEqual(unheld, []);
});

test("every file and folder a service keeps state in is in the registry", () => {
  const files = named(["src/services", "src/shared", "src/providers", "src/secrets", "src/browsers"], STATE_FILES);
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

// The head's collections are classified beside its database (`apps/librechat/config/record-owners.js`); here, everything else a store keeps.
test("every store outside the head's database says whose its records are, each state file with it", () => {
  const entries = [...[PERSON, SHARED, TEAM].flatMap((kind) => Object.values(kind)), ...Object.entries(INSTALLATION).map(([of, entry]) => ({ of, ...entry }))];
  const outside = STORES.filter((store) => store.by !== "head" || store.id === "devices");
  assert.deepEqual(missing(outside.map((store) => store.id), entries.map((entry) => entry.of)), [], "say whose it is in owners.mjs");
  assert.deepEqual(missing(entries.map((entry) => entry.of), STORES.map((store) => store.id)), [], "an entry of owners.mjs names no store");
  for (const store of outside) assert.deepEqual(missing(store.state ?? [], entries.filter((entry) => entry.of === store.id).flatMap((entry) => entry.files ?? [])), [], `${store.id}: say whose these are in owners.mjs`);
  for (const entry of entries) assert.ok(entry.why, entry.of);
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

// The export is the erasure's mirror: a store listed for erasure cannot be forgotten by it.
test("every store says what a person's export gives of it or why nothing, what gives it is written, and the export's page has its words", () => {
  const require = createRequire(import.meta.url);
  const { EXPORTERS } = require("../../apps/librechat/api/server/services/tenantExportHead.js");
  const { TEXTS } = require("../../apps/librechat/api/server/services/tenantExportIndex.js");
  assert.deepEqual(STORES.filter((store) => Boolean(store.export) === Boolean(store.noExport)).map((store) => store.id), []);
  const written = {
    head: EXPORTERS,
    "memory-gate": memoryExporters({}),
    workspace: workspaceExporters({}),
    artifacts: artifactsExporters({}),
    pages: pagesExporters({}),
    projects: projectsExporters({}),
    skills: skillsExporters({}),
    watch: watchExporters({}),
    planning: planningExporters({}),
    escalation: escalationExporters({}),
    code: codeExporters({}),
    settings: settingsExporters({}),
  };
  const listed = {};
  for (const store of STORES.filter((each) => each.export)) (listed[exporterOf(store)] ??= []).push(store.id);
  assert.deepEqual(Object.fromEntries(Object.entries(written).map(([by, exporters]) => [by, Object.keys(exporters).sort()])), Object.fromEntries(Object.entries(listed).map(([by, ids]) => [by, ids.sort()])));
  for (const language of ["en", "it"]) {
    assert.deepEqual(Object.keys(TEXTS[language].STORES).sort(), STORES.filter((store) => store.export).map((store) => store.id).sort(), language);
    assert.deepEqual(Object.keys(TEXTS[language].WITHHELD).sort(), STORES.filter((store) => store.noExport).map((store) => store.id).sort(), language);
  }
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
  const exported = exportTargets({ features: { memory: true, settings: true, artifacts: true }, servers: [], settings: { port: 8328 } });
  assert.equal(exported.services.settings, "http://127.0.0.1:8328/export");
  assert.equal(exported.services.workspace, undefined, "a part the tenant does not run is not asked");
});

test("the head is told where to say that access ended only where desktops may be open", () => {
  const workspace = { name: "workspace", transport: { kind: "streamable-http", url: "http://127.0.0.1:8330/mcp" } };
  const targets = (features) => erasureTargets({ features, servers: [workspace] });
  assert.equal(targets({ workspace: true }).accessEnded, undefined);
  assert.deepEqual(targets({ workspace: true, desktop: true }).accessEnded, ["http://127.0.0.1:8330/erase/access-ended"]);
});
