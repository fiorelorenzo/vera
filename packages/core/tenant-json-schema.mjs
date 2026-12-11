// LOR-633: the tenant schema as a JSON Schema a settings screen can be generated from.
//
// The schema is walked here, and the metadata a screen needs (a label and help text in Italian and
// English, a group, a restart class) lives in a parallel table keyed by the field's path,
// `tenant-fields.mjs`, which zod's own `z.toJSONSchema` has no place for. A field's English help
// falls back to its `.describe()` text, which is where the older settings (`dispatch.*`, `gates.*`)
// already keep it.
//
// Path syntax, one string per property of an object at any depth:
//   `features.dispatch`          a property
//   `voices[].avatar.hue`        a property of every element of an array
//   `brand.palette.*.fg`         a property of every value of a record
// A property that appears under several arms of a union (`auth.kind`) has one entry for all of
// them: the arms agree on what it means.
//
// Every property node of the output carries `x-assistant: { label, help, group, restart,
// services? }`, plus `title` and `description` in English for a consumer that knows only the
// standard keywords. `tenant-json-schema.test.mjs` fails for a field with no entry (and for an
// entry with no field), so a field added to `tenant.mjs` cannot ship without them.
import { TenantSchema } from "./tenant.mjs";
import { FIELDS, GROUPS, RESTART_CLASSES } from "./tenant-fields.mjs";

const unwrap = (schema) => {
  let s = schema;
  let optional = false;
  let defaultValue;
  let hasDefault = false;
  let nullable = false;
  let description = schema.description;
  for (;;) {
    const { def } = s;
    if (def.type === "optional") {
      optional = true;
      s = def.innerType;
    } else if (def.type === "nullable") {
      nullable = true;
      s = def.innerType;
    } else if (def.type === "default" || def.type === "prefault") {
      hasDefault = true;
      defaultValue = def.defaultValue;
      s = def.innerType;
    } else if (def.type === "pipe") {
      // transform / preprocess: the shape a person writes is the schema on the other side of the transform.
      s = def.out.def.type === "transform" ? def.in : def.out;
    } else {
      break;
    }
    description ??= s.description;
  }
  return { schema: s, optional, hasDefault, defaultValue, nullable, description };
};

/** Every property of every object reachable from `schema`, as `[path, zodSchema]`. A property under
 *  several arms of a union is listed once per arm. */
export function* walkFields(schema, base = "") {
  const { schema: s } = unwrap(schema);
  switch (s.def.type) {
    case "object":
      for (const [key, child] of Object.entries(s.shape)) {
        const path = base ? `${base}.${key}` : key;
        yield [path, child];
        yield* walkFields(child, path);
      }
      break;
    case "array":
      yield* walkFields(s.def.element, `${base}[]`);
      break;
    case "record":
      yield* walkFields(s.def.valueType, `${base}.*`);
      break;
    case "union":
      for (const option of s.def.options) yield* walkFields(option, base);
      break;
    default:
      break;
  }
}

/** The metadata of one path with `group`/`restart`/`services` inherited from the nearest ancestor
 *  entry that has them, and the English help falling back to the zod description. */
export function resolveField(path, description, fields = FIELDS) {
  const entry = fields[path];
  if (!entry) return null;
  const chain = [];
  for (let p = path; p; p = parentPath(p)) if (fields[p]) chain.push(fields[p]);
  const inherited = (key) => chain.find((e) => e[key] !== undefined)?.[key];
  const help = { en: entry.help.en ?? description, it: entry.help.it };
  const out = {
    label: entry.label,
    help,
    group: inherited("group"),
    restart: inherited("restart"),
  };
  // `services` come from the nearest entry that sets them or sets a `restart` class of its own (a
  // narrower class drops the parent's services, which belonged to the parent's class).
  const owner = chain.find((e) => e.restart !== undefined || e.services !== undefined);
  if (owner?.services) out.services = owner.services;
  return out;
}

function parentPath(path) {
  // `a.b[].c` -> `a.b[]` -> `a.b` -> `a`
  if (path.endsWith("[]")) return path.slice(0, -2);
  const dot = path.lastIndexOf(".");
  if (dot === -1) return "";
  return path.slice(0, dot);
}

const REGEX_FORMATS = { url: "uri", email: "email" };

// A zod 4 string is a `string` schema or one of its format subclasses (`z.email()`, `z.url()`: `def.format` on the schema itself),
// each with the checks added by `.min()`, `.regex()` and `.email()` (`def.checks`, each check's own `def.check` kind).
function stringSchema(def) {
  const out = { type: "string" };
  if (REGEX_FORMATS[def.format]) out.format = REGEX_FORMATS[def.format];
  for (const { _zod: { def: check } } of def.checks ?? []) {
    if (check.check === "min_length") out.minLength = check.minimum;
    else if (check.check === "max_length") out.maxLength = check.maximum;
    else if (check.check === "string_format" && check.format === "regex") out.pattern = check.pattern.source;
    else if (check.check === "string_format" && REGEX_FORMATS[check.format]) out.format = REGEX_FORMATS[check.format];
  }
  return out;
}

function numberSchema(def) {
  const out = { type: "number" };
  for (const { _zod: { def: check } } of def.checks ?? []) {
    if (check.check === "number_format") out.type = "integer";
    else if (check.check === "greater_than") out[check.inclusive ? "minimum" : "exclusiveMinimum"] = check.value;
    else if (check.check === "less_than") out[check.inclusive ? "maximum" : "exclusiveMaximum"] = check.value;
  }
  return out;
}

function convert(schema, path) {
  const { schema: s, hasDefault, defaultValue, nullable } = unwrap(schema);
  const { def } = s;
  let out;
  switch (def.type) {
    case "string":
      out = stringSchema(def);
      break;
    case "number":
      out = numberSchema(def);
      break;
    case "boolean":
      out = { type: "boolean" };
      break;
    case "literal":
      out = { const: def.values[0] };
      break;
    case "enum":
      out = { type: "string", enum: [...s.options] };
      break;
    case "unknown":
    case "any":
      out = {};
      break;
    case "array": {
      out = { type: "array", items: convert(def.element, `${path}[]`) };
      const minLength = (def.checks ?? []).find((c) => c._zod.def.check === "min_length");
      if (minLength?._zod.def.minimum) out.minItems = minLength._zod.def.minimum;
      break;
    }
    case "record":
      out = { type: "object", additionalProperties: convert(def.valueType, `${path}.*`) };
      break;
    case "union":
      out = { anyOf: def.options.map((option) => convert(option, path)) };
      break;
    case "object": {
      const properties = {};
      const required = [];
      for (const [key, child] of Object.entries(s.shape)) {
        const childPath = path ? `${path}.${key}` : key;
        const inner = unwrap(child);
        properties[key] = withMetadata(convert(child, childPath), childPath, inner.description);
        if (!inner.optional && !inner.hasDefault) required.push(key);
      }
      out = { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false };
      break;
    }
    default:
      throw new Error(`tenant-json-schema: no JSON Schema for zod type ${def.type} at ${path || "<root>"}`);
  }
  if (hasDefault) out.default = defaultValue;
  if (nullable) out = { anyOf: [out, { type: "null" }] };
  return out;
}

function withMetadata(node, path, description) {
  const meta = resolveField(path, description);
  if (!meta) return node;
  const out = { ...node, title: meta.label.en };
  if (meta.help?.en) out.description = meta.help.en;
  out["x-assistant"] = meta;
  return out;
}

/**
 * The tenant schema as a JSON Schema (draft 2020-12). Every property, at any depth, carries
 * `x-assistant`: `label` and `help` as `{ it, en }`, a `group` (one of `groups`) and a `restart`
 * class (one of `restartClasses`), plus the host `services` to restart when the class needs them.
 * The root's own `x-assistant` lists the groups and restart classes, labelled, in display order.
 */
export function tenantJsonSchema() {
  const root = convert(TenantSchema, "");
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "Tenant",
    ...root,
    "x-assistant": { groups: GROUPS, restartClasses: RESTART_CLASSES },
  };
}
