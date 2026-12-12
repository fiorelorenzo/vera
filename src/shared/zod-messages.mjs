// The words a failed field is reported in. A tenant file's author reads them (`tenant.yaml: <file> <path>: <message>`, in
// `assistant doctor`, `render` and the Settings area), and every page of the docs that quotes one quotes these:
// `Required`, `Expected string, received number`, `Invalid enum value. Expected 'a' | 'b', received 'c'`. zod 4 words the same
// failures differently (`Invalid input: expected string, received undefined`), so the loader passes `fieldMessage` as the
// parse's `error`, which zod asks only for an issue no schema or check has a message of its own for.

const quote = (value) => (typeof value === "string" ? `'${value}'` : value);
const join = (values, separator = " | ") => values.map(quote).join(separator);

/** What the value is, in the words of an `Expected <x>, received <y>` message. */
function parsedType(value) {
  switch (typeof value) {
    case "number":
      return Number.isNaN(value) ? "nan" : "number";
    case "object":
      if (value === null) return "null";
      if (Array.isArray(value)) return "array";
      if (value instanceof Map) return "map";
      if (value instanceof Set) return "set";
      if (value instanceof Date) return "date";
      return "object";
    default:
      return typeof value;
  }
}

const EXPECTED = { int: "integer", record: "object" };

/** The message of a value that is not one of `values`, a string that is not (`Invalid enum value`) or something that is not a string at all. */
export function enumMessage(values, input) {
  if (input === undefined) return "Required";
  if (typeof input !== "string") return `Expected ${join(values)}, received ${parsedType(input)}`;
  return `Invalid enum value. Expected ${join(values)}, received '${input}'`;
}

/**
 * The issues a person is shown. zod 4 still runs a length check on a value of the wrong type that has a length (a list given for a string
 * is also "too small" for a string), which zod 3 never did: a value of the wrong type is reported as that and nothing else.
 *
 * @param {import("zod").core.$ZodIssue[]} issues
 */
export function withoutShadowedIssues(issues) {
  const wrongType = new Set(issues.filter((issue) => issue.code === "invalid_type").map((issue) => JSON.stringify(issue.path)));
  return issues.filter((issue) => !((issue.code === "too_small" || issue.code === "too_big") && wrongType.has(JSON.stringify(issue.path))));
}

/**
 * @param {import("zod").core.$ZodRawIssue} issue
 * @returns {string | undefined} the message, or undefined to leave the issue to zod's own wording.
 */
export function fieldMessage(issue) {
  switch (issue.code) {
    case "invalid_type": {
      if (issue.input === undefined) return "Required";
      const received = issue.expected === "int" && typeof issue.input === "number" ? "float" : parsedType(issue.input);
      return `Expected ${EXPECTED[issue.expected] ?? issue.expected}, received ${received}`;
    }
    case "invalid_value": {
      if (issue.inst?._zod.def.type === "literal") return `Invalid literal value, expected ${JSON.stringify(issue.values[0])}`;
      return enumMessage(issue.values, issue.input);
    }
    case "unrecognized_keys":
      return `Unrecognized key(s) in object: ${join(issue.keys, ", ")}`;
    case "invalid_union": {
      // A discriminated union with no arm for the value it found: zod 3 named the arms.
      const { inst } = issue;
      if (issue.note === "No matching discriminator" && inst) return `Invalid discriminator value. Expected ${join([...inst._zod.propValues[issue.discriminator]])}`;
      return "Invalid input";
    }
    case "invalid_key":
      // A record key that failed: zod 3 reported what the key schema said, at the key.
      return issue.issues[0]?.message;
    case "invalid_format":
      return issue.format === "regex" ? "Invalid" : `Invalid ${issue.format}`;
    case "too_small": {
      const rule = issue.inclusive ? "at least" : undefined;
      if (issue.origin === "array") return `Array must contain ${rule ?? "more than"} ${issue.minimum} element(s)`;
      if (issue.origin === "string") return `String must contain ${rule ?? "over"} ${issue.minimum} character(s)`;
      if (issue.origin === "number" || issue.origin === "int") return `Number must be ${issue.inclusive ? "greater than or equal to " : "greater than "}${issue.minimum}`;
      return "Invalid input";
    }
    case "too_big": {
      const rule = issue.inclusive ? "at most" : undefined;
      if (issue.origin === "array") return `Array must contain ${rule ?? "less than"} ${issue.maximum} element(s)`;
      if (issue.origin === "string") return `String must contain ${rule ?? "under"} ${issue.maximum} character(s)`;
      if (issue.origin === "number" || issue.origin === "int") return `Number must be ${issue.inclusive ? "less than or equal to" : "less than"} ${issue.maximum}`;
      return "Invalid input";
    }
    case "not_multiple_of":
      return `Number must be a multiple of ${issue.divisor}`;
    default:
      return undefined;
  }
}
