import test from "node:test";
import assert from "node:assert/strict";
import { CAPABILITY, annotateSchema, changedPaths, classify, fieldFor, patternFor, policyFor } from "./fields.mjs";

test("a concrete path finds the metadata of its pattern, or of its nearest ancestor", () => {
  assert.equal(patternFor(["voices", 3, "prompt"]), "voices[].prompt");
  assert.equal(patternFor(["brand", "palette", "ink", "dark", "fg"]), "brand.palette.*.dark.fg");
  assert.equal(patternFor(["voices", 0, "deny", "hindsight", 2]), "voices[].deny");
  assert.equal(fieldFor(["voices", 0, "label"]).group, "voices");
  assert.equal(fieldFor(["voices", 0, "label"]).restart, "sync");
  assert.equal(fieldFor(["features", "browserPanel"]).services[0], "browser-live");
  assert.equal(patternFor(["nothing", "here"]), null);
});

test("the broadest class of a set of paths wins, and the services are collected", () => {
  assert.equal(classify([["voices", 0, "label"]]).restart, "sync");
  assert.equal(classify([["voices", 0, "label"], ["features", "browserPanel"]]).restart, "render");
  assert.equal(classify([["brand", "pwa", "name"], ["voices", 0, "label"]]).restart, "rebuild");
  assert.deepEqual(classify([["features", "browserPanel"]]).services, ["browser-live"]);
  assert.equal(classify([["unknown"]]).restart, "render", "a path with no metadata re-renders, the safe middle");
  assert.equal(classify([["domainAliases"]]).restart, "live");
  // The head reads who holds a role from `TENANT_ACCESS` in its environment, which only a render writes (an invite is made for an address the head must already see in its role).
  assert.equal(classify([["roles", 0, "members"]]).restart, "render");
  assert.equal(classify([["roles", 0, "members", 2]]).restart, "render");
  for (const key of ["name", "admin", "sections"]) assert.equal(classify([["roles", 0, key]]).restart, "render", `roles[].${key} is in TENANT_ACCESS too`);
});
test("what an app may be let into reaches the head only when it is recreated", () => {
  // The head is told in `TENANT_OUTSIDE`, which it reads from the environment it starts with.
  for (const path of [["features", "outside"], ["outside", "maxDays"], ["outside", "functions", "memory"], ["servers", 0, "outside"], ["voices", 0, "outside"]]) {
    assert.equal(classify([path]).restart, "render", path.join("."));
  }
});


test("what the head may write is a short allowlist", () => {
  const yes = (...path) => policyFor(path);
  assert.deepEqual(yes("features", "watch"), { editable: true, capability: CAPABILITY.write });
  assert.deepEqual(yes("voices", 0, "servers"), { editable: true, capability: CAPABILITY.write });
  assert.deepEqual(yes("servers", 2, "auth", "ref"), { editable: true, capability: CAPABILITY.write });
  assert.deepEqual(yes("credentials", "X"), { editable: true, capability: CAPABILITY.credentials });
  assert.deepEqual(yes("roles", 0, "members"), { editable: true, capability: CAPABILITY.users });
  assert.deepEqual(yes("brand", "theme", "accent"), { editable: true, capability: CAPABILITY.write });
  // The providers, their models, the defaults and the title model are the head's (a key goes through `credentials.write`).
  assert.deepEqual(yes("models"), { editable: true, capability: CAPABILITY.write });
  assert.deepEqual(yes("models", "providers", 1, "models", 0, "label"), { editable: true, capability: CAPABILITY.write });
  assert.deepEqual(yes("models", "routing", "chat"), { editable: true, capability: CAPABILITY.write });
  assert.deepEqual(yes("models", "titles", "model"), { editable: true, capability: CAPABILITY.write });
  assert.deepEqual(yes("roles", 0, "models", 1), { editable: true, capability: CAPABILITY.users });
  assert.deepEqual(yes("access", "member", "models"), { editable: true, capability: CAPABILITY.users });
  for (const path of [["id"], ["domain"], ["auth", "kind"], ["harness"], ["deploy", "profile"], ["dispatch", "port"], ["skillTrees"], ["skills"], ["inbox"], ["features", "settings"], ["settings", "port"], ["artifacts", "dir"], ["storage", "files", "urlExpirySeconds"], ["unknown"]]) {
    assert.equal(yes(...path).editable, false, path.join("."));
  }
});

test("the file storage is changed with settings.write (and by the owner alone, storage.mjs), and a change re-renders and recreates the head", () => {
  for (const key of ["kind", "bucket", "region", "endpoint", "account", "types"]) {
    assert.deepEqual(policyFor(["storage", "files", key]), { editable: true, capability: CAPABILITY.write }, key);
    assert.equal(classify([["storage", "files", key]]).restart, "render", key);
  }
});

test("the served schema marks every property that has metadata", () => {
  const schema = annotateSchema();
  let marked = 0;
  let unmarked = 0;
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    const meta = node["x-vera"];
    if (meta && node !== schema) (typeof meta.editable === "boolean" ? marked++ : unmarked++);
    for (const child of [...Object.values(node.properties ?? {}), node.items, node.additionalProperties, ...(node.anyOf ?? [])]) walk(child);
  };
  walk(schema);
  assert.ok(marked > 200);
  assert.equal(unmarked, 0);
});

test("changedPaths: leaves, arrays element by element, additions and removals", () => {
  assert.deepEqual(changedPaths({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 2 } }), []);
  assert.deepEqual(changedPaths({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 3, d: 4 } }), [["b", "c"], ["b", "d"]]);
  assert.deepEqual(changedPaths({ l: [1, 2, 3] }, { l: [1, 9] }), [["l", 1], ["l", 2]]);
  assert.deepEqual(changedPaths({ a: 1 }, {}), [["a"]]);
});

test("which browsers stay headed is read by the browser broker when it starts a container, and by nothing else: it restarts that one service", () => {
  assert.deepEqual(policyFor(["containerBrowser", "headed"]), { editable: true, capability: CAPABILITY.write });
  const { restart, services } = classify([["containerBrowser", "headed"]]);
  assert.equal(restart, "service");
  assert.deepEqual(services, ["browser-broker"]);
  assert.equal(classify([["containerBrowser", "memory"]]).restart, "render", "the rest of the block keeps its class");
});
