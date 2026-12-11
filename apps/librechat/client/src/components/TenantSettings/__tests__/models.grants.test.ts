import { EMPTY_STAGED, stage } from '../ops';
import {
  grantWords,
  keyGrantEdits,
  keyGrants,
  normalizeGrants,
  sameGrants,
  setModels,
  toggleAllModels,
  toggleModel,
  withPeople,
  withoutModel,
} from '../models/grants';

const every = ['m1', 'm2', 'm3'];

const config = {
  roles: [
    { name: 'Admins', admin: true },
    { name: 'Sales', models: ['key/m1', 'other/x'] },
    { name: 'Empty' },
  ],
  access: { member: { models: ['key/m2'] } },
  models: {
    providers: [
      {
        id: 'key',
        kind: 'anthropic',
        models: [
          { id: 'm1', label: 'One' },
          { id: 'm2', label: 'Two' },
          { id: 'm3', label: 'Three' },
        ],
        grants: [{ who: 'ann@example.com', models: ['m1'] }],
      },
      { id: 'other', kind: 'bedrock', models: [{ id: 'x', label: 'X' }] },
    ],
  },
};

describe('grants as a list', () => {
  it('is one per who, with the union of their models, every model winning, and nothing for an empty grant', () => {
    expect(
      normalizeGrants([
        { who: 'a@x.io', models: ['m1'] },
        { who: 'b@x.io', models: [] },
        { who: 'a@x.io', models: ['m2', 'm1'] },
        { who: 'c@x.io', models: ['m1'] },
        { who: 'c@x.io', models: ['*'] },
      ]),
    ).toEqual([
      { who: 'a@x.io', models: ['m1', 'm2'] },
      { who: 'c@x.io', models: ['*'] },
    ]);
    expect(
      sameGrants(
        [{ who: 'a@x.io', models: ['m1', 'm2'] }],
        [{ who: 'a@x.io', models: ['m2', 'm1'] }],
      ),
    ).toBe(true);
    expect(
      sameGrants([{ who: 'a@x.io', models: ['m1'] }], [{ who: 'a@x.io', models: ['*'] }]),
    ).toBe(false);
  });

  it("ticks a model on a row of every model as the other models, and 'all models' back and forth", () => {
    const all = [{ who: 'a@x.io', models: ['*'] }];
    expect(toggleModel(all, 'a@x.io', 'm2', every)).toEqual([
      { who: 'a@x.io', models: ['m1', 'm3'] },
    ]);
    expect(toggleAllModels(all, 'a@x.io', every)).toEqual([{ who: 'a@x.io', models: every }]);
    expect(toggleAllModels([{ who: 'a@x.io', models: ['m1'] }], 'a@x.io', every)).toEqual(all);
    expect(toggleModel([], 'a@x.io', 'm1', every)).toEqual([{ who: 'a@x.io', models: ['m1'] }]);
  });

  it('drops a row when its last model is unticked, and keeps the other rows where they were', () => {
    const grants = [
      { who: 'a@x.io', models: ['m1'] },
      { who: 'b@x.io', models: ['m1', 'm2'] },
    ];
    expect(toggleModel(grants, 'a@x.io', 'm1', every)).toEqual([grants[1]]);
    expect(setModels(grants, 'a@x.io', ['m3'])).toEqual([
      { who: 'a@x.io', models: ['m3'] },
      grants[1],
    ]);
  });

  it('says every model, or how many of the models of the account', () => {
    expect(grantWords({ models: ['*'] }, every)).toEqual({ kind: 'all' });
    expect(grantWords({ models: ['m1', 'gone'] }, every)).toEqual({
      kind: 'some',
      count: 1,
      total: 3,
    });
  });

  it('takes a model out of every grant that names it, dropping a grant it leaves empty and keeping a grant to every model', () => {
    expect(
      withoutModel(
        [
          { who: 'a@x.io', models: ['m1'] },
          { who: 'b@x.io', models: ['m1', 'm2'] },
          { who: 'c@x.io', models: ['*'] },
        ],
        'm1',
      ),
    ).toEqual([
      { who: 'b@x.io', models: ['m2'] },
      { who: 'c@x.io', models: ['*'] },
    ]);
  });

  it('keeps what the add flow cannot show (a role) and gives a new person every model', () => {
    expect(
      withPeople(
        [
          { who: 'a@x.io', models: ['m1'] },
          { who: 'role:Sales', models: ['m2'] },
          { who: 'b@x.io', models: ['*'] },
        ],
        ['a@x.io', 'c@x.io'],
      ),
    ).toEqual([
      { who: 'a@x.io', models: ['m1'] },
      { who: 'role:Sales', models: ['m2'] },
      { who: 'c@x.io', models: ['*'] },
    ]);
    expect(withPeople(undefined, [])).toEqual([]);
  });
});

describe("a key's grants", () => {
  it('reads the provider grants together with what the role lists name of that provider, and not of another', () => {
    expect(keyGrants(config, EMPTY_STAGED, 0)).toEqual([
      { who: 'ann@example.com', models: ['m1'] },
      { who: 'role:Sales', models: ['m1'] },
      { who: 'role:member', models: ['m2'] },
    ]);
    expect(keyGrants(config, EMPTY_STAGED, 1)).toEqual([{ who: 'role:Sales', models: ['x'] }]);
  });

  it('merges a role that holds a model both ways, and reads staged lists over saved ones', () => {
    const both = { ...config.models.providers[0], grants: [{ who: 'role:Sales', models: ['m3'] }] };
    const merged = { ...config, models: { providers: [both, config.models.providers[1]] } };
    expect(keyGrants(merged, EMPTY_STAGED, 0)).toContainEqual({
      who: 'role:Sales',
      models: ['m3', 'm1'],
    });
    const staged = stage(EMPTY_STAGED, config, ['roles', 1, 'models'], []);
    expect(keyGrants(config, staged, 0).some((grant) => grant.who === 'role:Sales')).toBe(false);
  });

  it("writes the grants alone and takes that provider's references out of the lists they migrate, leaving other providers' references", () => {
    const next = keyGrants(config, EMPTY_STAGED, 0);
    expect(keyGrantEdits(config, EMPTY_STAGED, 0, next)).toEqual([
      { path: ['models', 'providers', 0, 'grants'], value: next },
      { path: ['roles', 1, 'models'], value: ['other/x'] },
      { path: ['access', 'member', 'models'], value: [] },
    ]);
  });

  it('writes no grants key at all for an empty list on a provider that never had one', () => {
    expect(keyGrantEdits(config, EMPTY_STAGED, 1, [])).toEqual([
      { path: ['models', 'providers', 1, 'grants'], value: undefined },
      { path: ['roles', 1, 'models'], value: ['key/m1'] },
    ]);
    expect(keyGrantEdits(config, EMPTY_STAGED, 0, [])[0]).toEqual({
      path: ['models', 'providers', 0, 'grants'],
      value: [],
    });
  });
});
