import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import {
  SURFACE_CATALOG,
  SURFACE_LIMITS,
  actionMessage,
  displayText,
  readAction,
  readPointer,
  readSurface,
  reduceSurfaces,
  surfaceFits,
  surfaceValues,
  writePointer,
} from './index';

const fixtures = (group: 'valid' | 'invalid'): Array<[string, unknown]> =>
  fs
    .readdirSync(path.join(__dirname, 'fixtures', group))
    .map((file) => [
      file,
      JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', group, file), 'utf8')),
    ]);

const vendor = (file: string): Buffer => fs.readFileSync(path.join(__dirname, 'vendor', file));

const text = (id: string, value: unknown) => ({ id, component: 'Text', text: value });
const create = (components: unknown[], dataModel?: Record<string, unknown>) => ({
  version: '1.0',
  createSurface: { surfaceId: 's', components, ...(dataModel && { dataModel }) },
});

describe('the card language', () => {
  it.each(fixtures('valid'))('reads the valid surface %s', (_file, document) => {
    const read = readSurface(document);
    expect(read).toMatchObject({ ok: true });
  });

  it.each(fixtures('invalid'))('refuses %s and keeps its text fallback', (_file, document) => {
    const read = readSurface(document);
    expect(read.ok).toBe(false);
    expect(read.fallback).toBe((document as { fallback: string }).fallback);
  });

  it('says which part of a surface it refused', () => {
    const read = readSurface({
      fallback: 'x',
      messages: [create([{ id: 'root', component: 'Video', url: 'https://example.com/v' }])],
    });
    expect(read).toMatchObject({
      ok: false,
      error: { surfaceId: 's', path: '/0/createSurface/components/0/component' },
    });
  });

  it('refuses a document past the size cap', () => {
    const huge = 'a'.repeat(SURFACE_LIMITS.chars);
    expect(readSurface({ fallback: 'x', messages: [create([text('root', huge)])] }).ok).toBe(false);
  });

  it('cuts a string longer than a surface draws', () => {
    expect(displayText('a'.repeat(SURFACE_LIMITS.text + 100))).toHaveLength(
      SURFACE_LIMITS.text + 1,
    );
  });

  it('sends an untouched input whole, however long it is', () => {
    const body = 'a'.repeat(SURFACE_LIMITS.text + 100);
    const read = readSurface({
      fallback: 'x',
      messages: [
        create(
          [
            {
              id: 'root',
              component: 'vera.MessageDraft',
              channel: 'Mail',
              to: 'sam@example.com',
              body: { '@path': '/body' },
              editable: true,
            },
          ],
          { body },
        ),
      ],
    });
    if (!read.ok) {
      throw new Error(read.error.message);
    }
    expect(surfaceValues(read.surface, read.surface.data, {})).toEqual({ root: body });
  });

  it('refuses data a reference brought when it would draw too much', () => {
    const read = readSurface({
      fallback: 'x',
      messages: [
        {
          version: '1.0',
          createSurface: {
            surfaceId: 's',
            metadata: { extensions: { vera_refs: { '/rows': { call: 'toolu_1' } } } },
            components: [
              { id: 'root', component: 'Column', children: ['t', 't', 't', 't'] },
              {
                id: 't',
                component: 'vera.Table',
                columns: Array.from({ length: 12 }, (_, i) => ({ key: `c${i}`, label: 'C' })),
                rows: { '@path': '/rows' },
              },
            ],
          },
        },
      ],
    });
    if (!read.ok) {
      throw new Error(read.error.message);
    }
    expect(surfaceFits(read.surface, { rows: Array.from({ length: 2 }, () => ({})) })).toBe(true);
    expect(surfaceFits(read.surface, { rows: Array.from({ length: 100 }, () => ({})) })).toBe(
      false,
    );
  });

  it('applies updates to a surface it already holds', () => {
    const first = reduceSurfaces([create([text('root', { '@path': '/name' })], { name: 'a' })]);
    if (!first.ok) {
      throw new Error(first.error.message);
    }
    const next = reduceSurfaces(
      [{ version: '1.0', updateDataModel: { surfaceId: 's', path: '/name', value: 'b' } }],
      first.surfaces,
    );
    expect(next.ok && next.surfaces.get('s')?.data).toEqual({ name: 'b' });
    expect(first.surfaces.get('s')?.data).toEqual({ name: 'a' });
  });

  it('never writes through a key that reaches a prototype', () => {
    const data = writePointer({}, '/__proto__/polluted', true);
    expect(data).toEqual({});
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(readPointer({}, '/constructor/name')).toBeUndefined();
  });

  it('builds the action message with the context read from the data model', () => {
    const pressed = readAction(
      { action: { event: { name: 'answer', context: { body: { '@path': '/body' } } } } },
      { body: 'Hello' },
    );
    expect(pressed && actionMessage('s', 'send', pressed, new Date(0))).toEqual({
      version: '1.0',
      action: {
        name: 'answer',
        surfaceId: 's',
        sourceComponentId: 'send',
        timestamp: '1970-01-01T00:00:00.000Z',
        context: { body: 'Hello' },
      },
    });
  });
});

describe('the vendored A2UI schema', () => {
  const upstream = JSON.parse(vendor('UPSTREAM.json').toString()) as {
    commit: string;
    files: Record<string, { sha256: string }>;
  };

  it.each(Object.entries(upstream.files))('%s is the file of the pinned commit', (file, pin) => {
    expect(createHash('sha256').update(vendor(file)).digest('hex')).toBe(pin.sha256);
  });

  /** The validator's own tables must not drift from the catalog they are a subset of. */
  it('allows no property the pinned basic catalog does not define', () => {
    type Schema = {
      properties?: Record<string, unknown>;
      required?: string[];
      allOf?: Schema[];
    };
    const catalog = JSON.parse(vendor('basic_catalog.json').toString()) as {
      components: Record<string, Schema>;
    };
    type Flat = { properties: Record<string, unknown>; required: string[] };
    const flat = (schema: Schema): Flat =>
      (schema.allOf ?? []).reduce<Flat>(
        (held, part) => {
          const inner = flat(part);
          return {
            properties: { ...held.properties, ...inner.properties },
            required: [...held.required, ...inner.required],
          };
        },
        { properties: schema.properties ?? {}, required: schema.required ?? [] },
      );
    const basic = Object.entries(SURFACE_CATALOG).filter(([name]) => !name.startsWith('vera.'));
    expect(basic).toHaveLength(13);
    for (const [name, spec] of basic) {
      const upstreamSpec = flat(catalog.components[name]);
      expect(Object.keys(upstreamSpec.properties)).toEqual(
        expect.arrayContaining(Object.keys(spec.props)),
      );
      expect([...spec.required].sort()).toEqual(
        upstreamSpec.required.filter((prop) => prop !== 'component').sort(),
      );
    }
  });
});
