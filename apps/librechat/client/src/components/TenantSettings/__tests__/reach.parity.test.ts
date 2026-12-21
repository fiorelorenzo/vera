import { EMPTY_STAGED, stage } from '../ops';
import { RESTART_ORDER, reachOf, restartOfPaths } from '../reach';
import type { Path, SchemaNode } from '../types';
import { END_ACCESS_RESTART } from '../people/endAccess';
import fixture from './restart-classes.json';

/**
 * The bar says what saving will do from the schema's restart classes, and the service does it from `fieldFor`. `restart-classes.json` is what
 * `tools/settings-restart-classes.mjs` reads from the service for the paths the head stages (a host test fails when it is stale), with the schema
 * pruned to what those paths walk through, so the two cannot drift: a path the bar classes differently from the service fails here. The fork's
 * specs cannot import the service's own modules, which is why the table is committed.
 */
const { classes, paths, schema } = fixture as unknown as {
  classes: string[];
  paths: Array<{ path: Path; restart: string }>;
  schema: SchemaNode;
};

describe('what the bar says against what the service does', () => {
  it('orders the restart classes as the schema lists them', () => {
    expect([...RESTART_ORDER]).toEqual(classes);
  });

  it.each(paths.map((entry) => [JSON.stringify(entry.path), entry] as const))(
    'gives %s the class the service gives it',
    (_label, { path, restart }) => {
      const staged = stage(EMPTY_STAGED, {}, path, 'changed');
      expect(reachOf(staged, {}, schema, 'en').restart).toBe(restart);
      expect(restartOfPaths(schema, [path])).toBe(restart);
    },
  );
});

describe('ending a person’s access', () => {
  it('names the restart class the service gives the roster change it applies', () => {
    const entry = paths.find(({ path }) => path[0] === 'roles' && path[2] === 'members');
    expect(END_ACCESS_RESTART).toBe(entry?.restart);
    expect(END_ACCESS_RESTART).not.toBe('live');
  });
});
