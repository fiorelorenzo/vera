import { z } from 'zod';
import { withoutShadowedIssues } from '../src/zodCompat';
import { partialWithoutDefaults } from '../src/zod';

/** What a person reads next to a field that failed, as the registration form and the config errors show it. */
function problems(schema: z.ZodType, value: unknown): string[] {
  const result = schema.safeParse(value);
  expect(result.success).toBe(false);
  if (result.success) {
    return [];
  }
  return withoutShadowedIssues(result.error.issues).map(
    (issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`,
  );
}

describe('the words a failed field is reported in', () => {
  it('says Required for a field left out and what it was given for one of the wrong type', () => {
    const schema = z.object({
      name: z.string(),
      port: z.number(),
      on: z.boolean(),
      tags: z.array(z.string()),
      limits: z.object({ rpm: z.number() }),
    });
    expect(problems(schema, {})).toEqual([
      'name: Required',
      'port: Required',
      'on: Required',
      'tags: Required',
      'limits: Required',
    ]);
    expect(problems(schema, { name: 5, port: '80', on: null, tags: {}, limits: [] })).toEqual([
      'name: Expected string, received number',
      'port: Expected number, received string',
      'on: Expected boolean, received null',
      'tags: Expected array, received object',
      'limits: Expected object, received array',
    ]);
  });

  it('tells a float from a whole number, and calls a record an object', () => {
    expect(problems(z.object({ port: z.number().int() }), { port: 80.5 })).toEqual([
      'port: Expected integer, received float',
    ]);
    expect(
      problems(z.object({ labels: z.record(z.string(), z.string()) }), { labels: 'x' }),
    ).toEqual(['labels: Expected object, received string']);
  });

  it('names what an enum allowed and what it was given', () => {
    const schema = z.object({ mode: z.enum(['ask', 'allow']) });
    expect(problems(schema, { mode: 'never' })).toEqual([
      "mode: Invalid enum value. Expected 'ask' | 'allow', received 'never'",
    ]);
    expect(problems(schema, { mode: 3 })).toEqual([
      "mode: Expected 'ask' | 'allow', received number",
    ]);
    expect(problems(schema, {})).toEqual(['mode: Required']);
  });

  it('words a literal, an unknown key, a union and a discriminated union', () => {
    expect(problems(z.object({ version: z.literal(2) }), { version: 3 })).toEqual([
      'version: Invalid literal value, expected 2',
    ]);
    expect(problems(z.object({ a: z.string() }).strict(), { a: 'x', extra: 1, other: 2 })).toEqual([
      "<root>: Unrecognized key(s) in object: 'extra', 'other'",
    ]);
    expect(problems(z.object({ v: z.union([z.string(), z.number()]) }), { v: true })).toEqual([
      'v: Invalid input',
    ]);
    const kinds = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('stdio') }),
      z.object({ kind: z.literal('http') }),
    ]);
    expect(problems(kinds, { kind: 'ssh' })).toEqual([
      "kind: Invalid discriminator value. Expected 'stdio' | 'http'",
    ]);
  });

  it('words a string that does not have the format, and the limits on length and size', () => {
    expect(problems(z.object({ id: z.string().regex(/^[a-z]+$/) }), { id: 'A1' })).toEqual([
      'id: Invalid',
    ]);
    expect(problems(z.object({ mail: z.string().email() }), { mail: 'nobody' })).toEqual([
      'mail: Invalid email',
    ]);
    expect(problems(z.object({ s: z.string().min(3) }), { s: 'ab' })).toEqual([
      's: String must contain at least 3 character(s)',
    ]);
    expect(problems(z.object({ s: z.string().max(2) }), { s: 'abc' })).toEqual([
      's: String must contain at most 2 character(s)',
    ]);
    expect(problems(z.object({ l: z.array(z.string()).min(1) }), { l: [] })).toEqual([
      'l: Array must contain at least 1 element(s)',
    ]);
    expect(problems(z.object({ l: z.array(z.string()).max(1) }), { l: ['a', 'b'] })).toEqual([
      'l: Array must contain at most 1 element(s)',
    ]);
    expect(problems(z.object({ n: z.number().min(1024) }), { n: 80 })).toEqual([
      'n: Number must be greater than or equal to 1024',
    ]);
    expect(problems(z.object({ n: z.number().max(10) }), { n: 11 })).toEqual([
      'n: Number must be less than or equal to 10',
    ]);
    expect(problems(z.object({ n: z.number().gt(0) }), { n: 0 })).toEqual([
      'n: Number must be greater than 0',
    ]);
    expect(problems(z.object({ n: z.number().multipleOf(5) }), { n: 7 })).toEqual([
      'n: Number must be a multiple of 5',
    ]);
  });

  it('keeps a message the schema wrote itself', () => {
    expect(problems(z.object({ s: z.string().min(3, 'too short') }), { s: 'ab' })).toEqual([
      's: too short',
    ]);
    expect(
      problems(z.object({ s: z.string().refine((value) => value === 'ok', 'must be ok') }), {
        s: 'no',
      }),
    ).toEqual(['s: must be ok']);
  });

  it('reports a value of the wrong type as that and not also as too short', () => {
    const schema = z.object({ s: z.string().min(3) });
    const value = { s: ['a', 'b'] };
    const raw = schema.safeParse(value);
    expect(raw.success ? [] : raw.error.issues.length).toBeGreaterThan(1);
    expect(problems(schema, value)).toEqual(['s: Expected string, received array']);
  });
});

describe('partialWithoutDefaults', () => {
  const schema = z.object({
    enabled: z.boolean().default(true),
    limit: z.number().int().default(5).describe('Requests per minute'),
    name: z.string(),
  });

  it('leaves a key that is not in the update out, where zod 4 `.partial()` writes its default', () => {
    expect(schema.partial().parse({ name: 'x' })).toEqual({ enabled: true, limit: 5, name: 'x' });
    expect(partialWithoutDefaults(schema).parse({ name: 'x' })).toEqual({ name: 'x' });
    expect(partialWithoutDefaults(schema).parse({})).toEqual({});
  });

  it('still checks the keys the update names', () => {
    expect(partialWithoutDefaults(schema).safeParse({ limit: 1.5 }).success).toBe(false);
    expect(partialWithoutDefaults(schema).parse({ enabled: false, limit: 9 })).toEqual({
      enabled: false,
      limit: 9,
    });
  });

  it('keeps the catchall of an object that has one', () => {
    const open = z.object({ a: z.string().default('x') }).catchall(z.number());
    const partial = partialWithoutDefaults(open);
    expect(partial.parse({ extra: 1 })).toEqual({ extra: 1 });
    expect(partial.safeParse({ extra: 'no' }).success).toBe(false);
  });
});
