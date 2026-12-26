import en from '~/locales/en/translation.json';
import italian from '~/locales/it/translation.json';
import { EMPTY_STAGED, stage } from '../ops';
import {
  READ_CODES,
  READ_CODE_FALLBACK,
  readCodeKey,
  heldByLists,
  removalEdits,
  rowState,
  withEnabled,
} from '../models/catalogOps';
import type { ModelCatalogModel } from '../types';

const config = {
  roles: [
    { name: 'Admins', admin: true },
    { name: 'Staff', models: ['a/one', 'a/two'] },
    { name: 'Empty' },
  ],
  access: { member: { models: ['a/two'] } },
  models: {
    providers: [
      {
        id: 'a',
        models: [
          { id: 'one', label: 'One' },
          { id: 'two', label: 'Two' },
        ],
      },
    ],
  },
};

const model = (over: Partial<ModelCatalogModel>): ModelCatalogModel => ({
  id: 'x',
  label: 'X',
  enabled: false,
  upstream: 'listed',
  new: false,
  hidden: false,
  retired: false,
  uses: [],
  givenTo: [],
  ...over,
});

describe('the words for a failed read', () => {
  it('has a label in both languages for every code the service names, and a generic one for the rest', () => {
    // The codes of `modelCatalog.providers[].code` (docs/develop/servers/settings.md).
    expect(Object.keys(READ_CODES).sort()).toEqual(
      [
        'auth',
        'bad_url',
        'blocked',
        'certificate',
        'empty',
        'no_key',
        'not_configured',
        'proxy_error',
        'rate_limited',
        'refused',
        'server',
        'timeout',
        'unreachable',
        'unreadable',
      ].sort(),
    );
    for (const key of [...Object.values(READ_CODES), READ_CODE_FALLBACK]) {
      expect((en as Record<string, string>)[key]).toBeTruthy();
      expect((italian as Record<string, string>)[key]).toBeTruthy();
    }
    expect(readCodeKey('auth')).toBe(READ_CODES.auth);
    expect(readCodeKey('brand_new')).toBe(READ_CODE_FALLBACK);
    expect(readCodeKey('toString')).toBe(READ_CODE_FALLBACK);
    expect(readCodeKey(undefined)).toBe(READ_CODE_FALLBACK);
  });
});

describe('enabling and removing', () => {
  it('appends a model once, keeping the list it was given untouched', () => {
    const list = [{ id: 'one', label: 'One' }];
    expect(withEnabled(list, { id: 'two', label: 'Two' })).toEqual([
      { id: 'one', label: 'One' },
      { id: 'two', label: 'Two' },
    ]);
    expect(withEnabled(list, { id: 'one', label: 'Other' })).toEqual(list);
    expect(list).toHaveLength(1);
  });

  it('takes a model out of the provider and out of each list that holds it, reading the staged lists', () => {
    const edits = removalEdits(config, EMPTY_STAGED, 0, 'a', 'two');
    expect(edits).toEqual([
      { path: ['models', 'providers', 0, 'models'], value: [{ id: 'one', label: 'One' }] },
      { path: ['roles', 1, 'models'], value: ['a/one'] },
      { path: ['access', 'member', 'models'], value: [] },
    ]);
    const staged = stage(EMPTY_STAGED, config, ['roles', 1, 'models'], ['a/two']);
    expect(removalEdits(config, staged, 0, 'a', 'two')[1]).toEqual({
      path: ['roles', 1, 'models'],
      value: [],
    });
  });

  it('takes the model out of every grant of its provider, dropping a grant left with nothing and keeping one for every model', () => {
    const keyed = {
      ...config,
      roles: [{ name: 'Staff' }],
      access: { member: {} },
      models: {
        providers: [
          {
            id: 'a',
            models: [
              { id: 'one', label: 'One' },
              { id: 'two', label: 'Two' },
            ],
            grants: [
              { who: 'ann@example.com', models: ['two'] },
              { who: 'bob@example.com', models: ['one', 'two'] },
              { who: 'role:Staff', models: ['*'] },
            ],
          },
        ],
      },
    };
    const edits = removalEdits(keyed, EMPTY_STAGED, 0, 'a', 'two');
    expect(edits).toEqual([
      { path: ['models', 'providers', 0, 'models'], value: [{ id: 'one', label: 'One' }] },
      {
        path: ['models', 'providers', 0, 'grants'],
        value: [
          { who: 'bob@example.com', models: ['one'] },
          { who: 'role:Staff', models: ['*'] },
        ],
      },
    ]);
    expect(heldByLists(keyed, EMPTY_STAGED, 'a', 'two')).toBe(true);
    expect(heldByLists(keyed, EMPTY_STAGED, 'a', 'one')).toBe(true);
    const unnamed = { ...keyed.models.providers[0], grants: [] };
    expect(
      heldByLists({ ...keyed, models: { providers: [unnamed] } }, EMPTY_STAGED, 'a', 'two'),
    ).toBe(false);
  });
});

describe('what a row is once the staged list is read over it', () => {
  const staged = new Set(['kept', 'added']);
  it.each([
    [{ id: 'kept', enabled: true }, 'enabled'],
    [{ id: 'dropped', enabled: true }, 'staged_off'],
    [{ id: 'added', enabled: false, new: true }, 'staged_on'],
    [{ id: 'fresh', new: true }, 'new'],
    [{ id: 'plain' }, 'available'],
    [{ id: 'away', hidden: true }, 'hidden'],
  ])('%j is %s', (over, expected) => {
    expect(rowState(model(over as Partial<ModelCatalogModel>), staged)).toBe(expected);
  });
});
