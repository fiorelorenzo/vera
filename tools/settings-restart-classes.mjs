// The fixture the head's save bar is checked against: for each path the Settings head stages, the restart class the service gives it (`fieldFor`), the schema
// pruned to just what those paths walk through (so the head's own lookup runs on it), and the class order. The fork's specs cannot import `src/tenant` (its
// dependencies are the root package's), so the class table is read here, committed, and a host test fails when the committed file is stale.
//
//   node tools/settings-restart-classes.mjs            # prints whether the fixture is current
//   node tools/settings-restart-classes.mjs --write    # rewrites it
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tenantJsonSchema } from "../src/tenant/tenant-json-schema.mjs";
import { fieldFor } from "../src/services/settings/fields.mjs";

export const FIXTURE = fileURLToPath(
  new URL("../apps/librechat/client/src/components/TenantSettings/__tests__/restart-classes.json", import.meta.url),
);

/** The paths the Settings head stages: one per kind of field an area edits, with a list index where the field sits in a list. */
export const PATHS = [
  ["features", "browser"],
  ["voices", 0, "pictures"],
  ["containerBrowser", "headed"],
  ["features", "watch"],
  ["features", "initiative"],
  ["initiative", "every"],
  ["models", "services", "initiative", "model"],
  ["memory", "cleanup", "schedule"],
  ["persona", "name"],
  ["persona", "personality"],
  ["brand", "palette", "primary"],
  ["brand", "palette", "primary", "fg"],
  ["brand", "palette", "primary", "dark", "bg"],
  ["brand", "faceStyle"],
  ["welcome"],
  ["footer"],
  ["helpUrl"],
  ["locale", "timezone"],
  ["voices", 0, "label"],
  ["voices", 0, "model"],
  ["voices", 0, "avatar"],
  ["voices", 0, "owner"],
  ["voices", 0, "client"],
  ["voices", 0, "servers"],
  ["voices", 0, "describeIntent"],
  ["roles", 0, "grants"],
  ["roles", 0, "members"],
  // The slots a person's address moves through (People, "Change address": `src/tenant/address-slots.mjs`).
  ["roles", 0, "members", 0],
  ["access", "owner"],
  ["inbox", "senders", 0, "email"],
  ["models", "providers", 0, "grants", 0, "who"],
  ["secrets", "deploy", "owner"],
  ["secrets", "deploy", "grants", 0, "person"],
  ["roles", 0, "voices"],
  ["roles", 0, "models"],
  ["access", "member", "voicePicker"],
  ["access", "member", "models"],
  ["models", "providers"],
  ["models", "routing", "chat"],
  ["servers", 0, "owner"],
  ["servers", 0, "transport"],
  // The installation's file storage: an operator's field, shown read-only, which a render writes into librechat.yaml and the head's env.
  ["storage", "files", "bucket"],
  ["storage", "files", "credentials", "accessKeyId"],
];

/** The node a key leads to, the way the head's `nodeAt` reads it: properties by name, `items` for an index, a map's one node, a union's first arm that has it. */
function child(node, key) {
  const arms = node.anyOf ? [node, ...node.anyOf] : [node];
  if (typeof key === "number") {
    const arm = arms.find((a) => a.items);
    return arm ? { slot: "items", node: arm.items } : null;
  }
  const named = arms.find((a) => a.properties?.[key]);
  if (named) return { slot: "properties", key, node: named.properties[key] };
  const map = arms.find((a) => typeof a.additionalProperties === "object" && a.additionalProperties !== null);
  return map ? { slot: "additionalProperties", node: map.additionalProperties } : null;
}

function prune(node, keys, into) {
  const meta = node["x-vera"]?.restart;
  if (meta !== undefined) into["x-vera"] = { restart: meta };
  if (keys.length === 0) return into;
  const next = child(node, keys[0]);
  if (!next) return into;
  if (next.slot === "items") return prune(next.node, keys.slice(1), (into.items ??= {})), into;
  if (next.slot === "additionalProperties") {
    return prune(next.node, keys.slice(1), (into.additionalProperties ??= {})), into;
  }
  const props = (into.properties ??= {});
  return prune(next.node, keys.slice(1), (props[next.key] ??= {})), into;
}

export function build() {
  const schema = tenantJsonSchema();
  const pruned = {};
  for (const path of PATHS) prune(schema, path, pruned);
  return {
    classes: schema["x-vera"].restartClasses.map((c) => c.id),
    paths: PATHS.map((path) => ({ path, restart: fieldFor(path)?.restart ?? "render" })),
    schema: pruned,
  };
}

export const render = () => `${JSON.stringify(build(), null, 2)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--write")) {
    writeFileSync(FIXTURE, render());
    console.log(`wrote ${FIXTURE}`);
  } else {
    const current = readFileSync(FIXTURE, "utf8") === render();
    console.log(current ? "restart-classes.json is current" : "restart-classes.json is stale: run with --write");
    process.exitCode = current ? 0 : 1;
  }
}
