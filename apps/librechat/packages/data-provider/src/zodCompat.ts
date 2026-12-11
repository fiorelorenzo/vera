import { z } from 'zod';

/**
 * What zod 3 did and zod 4 does differently, where the app depends on the old behavior: the words a failed
 * field is reported in (a registration form shows them) and the issues listed for a value of the wrong type.
 * `.partial()` without defaults lives in `./zod`.
 */

const join = (values: unknown[], separator = ' | ') =>
  values.map((value) => (typeof value === 'string' ? `'${value}'` : String(value))).join(separator);

/** What the value is, in the words of an `Expected <x>, received <y>` message. */
function parsedType(value: unknown): string {
  switch (typeof value) {
    case 'number':
      return Number.isNaN(value) ? 'nan' : 'number';
    case 'object':
      if (value === null) {
        return 'null';
      }
      if (Array.isArray(value)) {
        return 'array';
      }
      if (value instanceof Map) {
        return 'map';
      }
      if (value instanceof Set) {
        return 'set';
      }
      if (value instanceof Date) {
        return 'date';
      }
      return 'object';
    default:
      return typeof value;
  }
}

const EXPECTED: Record<string, string | undefined> = { int: 'integer', record: 'object' };

function enumMessage(values: unknown[], input: unknown): string {
  if (input === undefined) {
    return 'Required';
  }
  if (typeof input !== 'string') {
    return `Expected ${join(values)}, received ${parsedType(input)}`;
  }
  return `Invalid enum value. Expected ${join(values)}, received '${input}'`;
}

/**
 * The words zod 3 gave a failed field (`Required`, `Expected string, received number`,
 * `String must contain at least 3 character(s)`), which the registration form shows and the specs
 * pin; zod 4 words them differently (`Too small: expected string to have >=3 characters`).
 * Installed once as zod's own error map, which it asks only for an issue that no schema or check has
 * a message for.
 */
export function legacyIssueMessage(issue: z.core.$ZodRawIssue): string | undefined {
  /* The raw issue types do not carry every field a given `code` has. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw = issue as Record<string, any>;
  switch (raw.code) {
    case 'invalid_type': {
      if (raw.input === undefined) {
        return 'Required';
      }
      const received =
        raw.expected === 'int' && typeof raw.input === 'number' ? 'float' : parsedType(raw.input);
      return `Expected ${EXPECTED[raw.expected] ?? raw.expected}, received ${received}`;
    }
    case 'invalid_value':
      if (raw.inst?._zod.def.type === 'literal') {
        return `Invalid literal value, expected ${JSON.stringify(raw.values[0])}`;
      }
      return enumMessage(raw.values, raw.input);
    case 'unrecognized_keys':
      return `Unrecognized key(s) in object: ${join(raw.keys, ', ')}`;
    case 'invalid_union': {
      /* A discriminated union with no arm for the value it found: zod 3 named the arms. */
      const propValues = raw.inst?._zod.propValues?.[raw.discriminator];
      if (raw.note === 'No matching discriminator' && propValues) {
        return `Invalid discriminator value. Expected ${join([...propValues])}`;
      }
      return 'Invalid input';
    }
    case 'invalid_key':
      /* A record key that failed: zod 3 reported what the key schema said, at the key. */
      return raw.issues[0]?.message;
    case 'invalid_format':
      return raw.format === 'regex' ? 'Invalid' : `Invalid ${raw.format}`;
    case 'too_small': {
      const rule = raw.inclusive ? 'at least' : undefined;
      if (raw.origin === 'array') {
        return `Array must contain ${rule ?? 'more than'} ${raw.minimum} element(s)`;
      }
      if (raw.origin === 'string') {
        return `String must contain ${rule ?? 'over'} ${raw.minimum} character(s)`;
      }
      if (raw.origin === 'number' || raw.origin === 'int') {
        return `Number must be ${raw.inclusive ? 'greater than or equal to ' : 'greater than '}${raw.minimum}`;
      }
      return 'Invalid input';
    }
    case 'too_big': {
      const rule = raw.inclusive ? 'at most' : undefined;
      if (raw.origin === 'array') {
        return `Array must contain ${rule ?? 'less than'} ${raw.maximum} element(s)`;
      }
      if (raw.origin === 'string') {
        return `String must contain ${rule ?? 'under'} ${raw.maximum} character(s)`;
      }
      if (raw.origin === 'number' || raw.origin === 'int') {
        return `Number must be ${raw.inclusive ? 'less than or equal to' : 'less than'} ${raw.maximum}`;
      }
      return 'Invalid input';
    }
    case 'not_multiple_of':
      return `Number must be a multiple of ${raw.divisor}`;
    default:
      return undefined;
  }
}

z.config({ customError: legacyIssueMessage });

/**
 * The issues a person is shown. zod 4 still runs a length check on a value of the wrong type that has a
 * length (a list given for a string is also "too small" for a string), which zod 3 never did: a value
 * of the wrong type is reported as that and nothing else.
 */
export function withoutShadowedIssues<T extends { code: string; path: PropertyKey[] }>(
  issues: T[],
): T[] {
  const wrongType = new Set(
    issues
      .filter((issue) => issue.code === 'invalid_type')
      .map((issue) => JSON.stringify(issue.path)),
  );
  return issues.filter(
    (issue) =>
      !(
        (issue.code === 'too_small' || issue.code === 'too_big') &&
        wrongType.has(JSON.stringify(issue.path))
      ),
  );
}
