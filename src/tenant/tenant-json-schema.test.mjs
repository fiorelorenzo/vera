import { test } from "node:test";
import assert from "node:assert/strict";
import { TenantSchema } from "./tenant.mjs";
import { tenantJsonSchema, walkFields, resolveField } from "./tenant-json-schema.mjs";
import { FIELDS, GROUPS, RESTART_CLASSES } from "./tenant-fields.mjs";

// The first description from the outside in, through optional, default and the schema either side of a transform.
const descriptionOf = (schema) => {
  for (let s = schema; s; s = s.def.innerType ?? (s.def.type === "pipe" ? (s.def.out.def.type === "transform" ? s.def.in : s.def.out) : undefined)) {
    if (s.description) return s.description;
  }
  return undefined;
};

/** Every distinct property path of the zod schema, with its `.describe()` text if it has one. */
function fieldPaths() {
  const paths = new Map();
  for (const [path, schema] of walkFields(TenantSchema)) paths.set(path, descriptionOf(schema) ?? paths.get(path));
  return paths;
}

const text = (value) => typeof value === "string" && value.trim().length > 0;

test("every field of the tenant schema has a label and help in Italian and English, a group and a restart class", () => {
  const groups = new Set(GROUPS.map((g) => g.id));
  const classes = new Set(RESTART_CLASSES.map((c) => c.id));
  const problems = [];
  for (const [path, description] of fieldPaths()) {
    const meta = resolveField(path, description);
    if (!meta) {
      problems.push(`${path}: no entry in tenant-fields.mjs`);
      continue;
    }
    for (const lang of ["en", "it"]) {
      if (!text(meta.label?.[lang])) problems.push(`${path}: no ${lang} label`);
      if (!text(meta.help?.[lang])) problems.push(`${path}: no ${lang} help`);
    }
    if (!groups.has(meta.group)) problems.push(`${path}: group "${meta.group}" is not one of ${[...groups].join(", ")}`);
    if (!classes.has(meta.restart)) problems.push(`${path}: restart class "${meta.restart}" is not one of ${[...classes].join(", ")}`);
    if (meta.restart === "service" && !meta.services?.length) problems.push(`${path}: restart "service" names no service`);
    if (meta.services && !meta.services.every(text)) problems.push(`${path}: services holds a non-name`);
  }
  assert.deepEqual(problems, []);
});

test("no entry in tenant-fields.mjs describes a field that no longer exists", () => {
  const paths = fieldPaths();
  const stale = Object.keys(FIELDS).filter((path) => !paths.has(path));
  assert.deepEqual(stale, []);
});

test("every group and every restart class is used, and ids are unique", () => {
  const used = new Set();
  const usedClasses = new Set();
  for (const [path, description] of fieldPaths()) {
    const meta = resolveField(path, description);
    used.add(meta.group);
    usedClasses.add(meta.restart);
  }
  assert.deepEqual(GROUPS.map((g) => g.id).filter((id) => !used.has(id)), []);
  assert.deepEqual(RESTART_CLASSES.map((c) => c.id).filter((id) => !usedClasses.has(id)), []);
  assert.equal(new Set(GROUPS.map((g) => g.id)).size, GROUPS.length);
  for (const entry of [...GROUPS, ...RESTART_CLASSES]) {
    for (const lang of ["en", "it"]) {
      assert.ok(text(entry.label[lang]) && text(entry.help[lang]), `${entry.id}: label and help in ${lang}`);
    }
  }
});

test("the exported JSON Schema carries the metadata on every property node", () => {
  const schema = tenantJsonSchema();
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.deepEqual(schema["x-vera"].groups.map((g) => g.id), GROUPS.map((g) => g.id));

  const missing = [];
  const visit = (node, path) => {
    if (!node || typeof node !== "object") return;
    if (node.properties) {
      for (const [key, child] of Object.entries(node.properties)) {
        const childPath = path ? `${path}.${key}` : key;
        const meta = child["x-vera"];
        if (!meta || !meta.label?.en || !meta.label?.it || !meta.help?.en || !meta.help?.it || !meta.group || !meta.restart) missing.push(childPath);
        visit(child, childPath);
      }
    }
    if (node.items) visit(node.items, `${path}[]`);
    if (node.additionalProperties && typeof node.additionalProperties === "object") visit(node.additionalProperties, `${path}.*`);
    for (const option of node.anyOf ?? []) visit(option, path);
  };
  visit(schema, "");
  assert.deepEqual(missing, []);

  const gates = schema.properties.gates.properties;
  assert.equal(gates.pendingTtlHours.default, 48);
  assert.equal(gates.pendingTtlHours.maximum, 720);
  assert.equal(gates.pendingTtlHours.type, "integer");
  assert.equal(gates.pendingTtlHours["x-vera"].help.en, "Hours before an unanswered question is closed as expired. Vera Code's questions do not expire.", "the zod .describe() text is the English help");
  assert.equal(gates.pendingTtlHours.description, gates.pendingTtlHours["x-vera"].help.en);
  assert.deepEqual(schema.properties.features.properties.escalation["x-vera"].services, ["escalation"]);
  assert.ok(schema.required.includes("persona") && !schema.required.includes("owner"));
});

test("group, restart class and services are inherited from the nearest parent entry", () => {
  const fields = {
    a: { label: { en: "a", it: "a" }, help: { en: "a", it: "a" }, group: "g", restart: "service", services: ["x.service"] },
    "a.b": { label: { en: "b", it: "b" }, help: { en: "b", it: "b" } },
    "a.c": { label: { en: "c", it: "c" }, help: { en: "c", it: "c" }, restart: "render" },
    "a.c.d": { label: { en: "d", it: "d" }, help: { it: "solo italiano" } },
  };
  assert.deepEqual(resolveField("a.b", undefined, fields), { label: { en: "b", it: "b" }, help: { en: "b", it: "b" }, group: "g", restart: "service", services: ["x.service"] });
  const c = resolveField("a.c", undefined, fields);
  assert.equal(c.restart, "render");
  assert.equal(c.services, undefined, "services belong to the class they were declared with");
  assert.deepEqual(resolveField("a.c.d", "english from describe", fields).help, { en: "english from describe", it: "solo italiano" });
  assert.equal(resolveField("a.z", undefined, fields), null);
});
