import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { EMPTY_STAGED, stage } from '../ops';
import { RESTART_ORDER, reachOf } from '../reach';
import type { SchemaNode } from '../types';

/**
 * The bar says what saving will do from the schema's restart classes, and the service does it from `fieldFor` over the same table. This asks the
 * real generated schema and the real `fieldFor` (run by node, as the service runs them) so the two cannot drift: a path the head stages that the
 * bar class differently from the service fails here.
 */
const ROOT = path.resolve(__dirname, '../../../../../../..');
const PATHS: Array<Array<string | number>> = [
  ['features', 'browser'],
  ['features', 'watch'],
  ['memory', 'cleanup', 'schedule'],
  ['persona', 'name'],
  ['persona', 'personality'],
  ['brand', 'palette', 'primary'],
  ['brand', 'palette', 'primary', 'fg'],
  ['brand', 'palette', 'primary', 'dark', 'bg'],
  ['welcome'],
  ['footer'],
  ['helpUrl'],
  ['locale', 'timezone'],
  ['voices', 0, 'label'],
  ['voices', 0, 'model'],
  ['voices', 0, 'avatar'],
  ['voices', 0, 'owner'],
  ['voices', 0, 'client'],
  ['voices', 0, 'servers'],
  ['voices', 0, 'describeIntent'],
  ['roles', 0, 'grants'],
  ['roles', 0, 'members'],
  ['roles', 0, 'voices'],
  ['roles', 0, 'models'],
  ['access', 'member', 'voicePicker'],
  ['access', 'member', 'models'],
  ['models', 'providers'],
  ['models', 'routing', 'chat'],
  ['servers', 0, 'owner'],
  ['servers', 0, 'transport'],
];

const SCRIPT = `
import { tenantJsonSchema } from './src/tenant/tenant-json-schema.mjs';
import { fieldFor } from './src/services/settings/fields.mjs';
const paths = ${JSON.stringify(PATHS)};
const schema = tenantJsonSchema();
const restarts = paths.map((p) => fieldFor(p)?.restart ?? 'render');
console.log(JSON.stringify({ schema, restarts, classes: schema['x-vera'].restartClasses.map((c) => c.id) }));
`;

const real = JSON.parse(
  execFileSync(process.execPath, ['--input-type=module', '-e', SCRIPT], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }),
) as { schema: SchemaNode; restarts: string[]; classes: string[] };

describe('what the bar says against what the service does', () => {
  it('orders the restart classes as the schema lists them', () => {
    expect([...RESTART_ORDER]).toEqual(real.classes);
  });

  it.each(PATHS.map((p, i) => [JSON.stringify(p), p, i] as const))(
    'gives %s the class the service gives it',
    (_label, fieldPath, index) => {
      const staged = stage(EMPTY_STAGED, {}, [...fieldPath], 'changed');
      expect(reachOf(staged, {}, real.schema, 'en').restart).toBe(real.restarts[index]);
    },
  );
});
