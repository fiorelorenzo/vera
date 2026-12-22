// The pinned omp's own word on its settings and models, asked before a run: omp replaces a value it does not accept with its default without
// a word, ignores a key it does not have, and picks a model of its own for a role that names one it does not know.

/** `omp config list` as `key -> type`, where an enum's type is its values: `  key = value (a|b|c)`. */
export function parseSchema(text) {
  const schema = new Map();
  for (const [, key, type] of text.matchAll(/^ {2}(\S+) = .*\(([^()]*)\)$/gm)) schema.set(key, type);
  return schema;
}

const TYPES = {
  boolean: (value) => typeof value === "boolean",
  number: (value) => typeof value === "number",
  string: (value) => typeof value === "string",
  array: Array.isArray,
  record: (value) => value !== null && typeof value === "object" && !Array.isArray(value),
};

/** What is wrong with `[key, value]` pairs, one sentence each naming the key. `null` unsets a setting and is always right. */
export function schemaProblems(entries, schema) {
  const problems = [];
  for (const [key, value] of entries) {
    const type = schema.get(key);
    if (type === undefined) problems.push(`omp has no setting ${key}`);
    else if (value === null) continue;
    else if (TYPES[type]) {
      if (!TYPES[type](value)) problems.push(`${key} is ${JSON.stringify(value)}, not a ${type}`);
    } else if (!type.split("|").includes(value)) problems.push(`${key} is ${JSON.stringify(value)}, not one of ${type.split("|").join(", ")}`);
  }
  return problems;
}

/** `provider/model:level` as its two parts; a model id may itself hold a colon, so only a known level is split off. */
export function splitSelector(selector, known) {
  if (known.has(selector)) return { model: selector };
  const at = selector.lastIndexOf(":");
  return at < 0 ? { model: selector } : { model: selector.slice(0, at), level: selector.slice(at + 1) };
}

/** What is wrong with the models of each role, against `omp models --json`: only what the run can authenticate for is listed. */
export function modelProblems(roles, listed) {
  const known = new Map(listed.map((model) => [model.selector, model]));
  const problems = [];
  for (const [role, selector] of Object.entries(roles)) {
    const { model, level } = splitSelector(selector, known);
    const found = known.get(model);
    if (!found) problems.push(`the model of the role ${role}, ${model}, is not one this run can use`);
    // `off` and `auto` are omp's own words for any model: no model lists them.
    else if (level !== undefined && level !== "off" && level !== "auto" && !(found.thinking ?? []).includes(level)) problems.push(`the role ${role} asks ${model} for the thinking level ${level}, which it does not have`);
  }
  return problems;
}
