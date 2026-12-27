import { checkpointOwnerNamespacePrefix, ownsCheckpointNamespace } from './checkpoints';

describe('a checkpoint namespace hashed before isolation (TENANT-ONLY)', () => {
  const env = { ...process.env };
  beforeAll(() => {
    process.env.TENANT_ISOLATION_STRICT = 'true';
    process.env.VERA_TENANT_ID = 'home';
  });
  afterAll(() => {
    process.env = env;
  });

  const before = `${checkpointOwnerNamespacePrefix('someone', undefined)}run`;

  it("is still its owner's where the records are the installation's", () => {
    expect(ownsCheckpointNamespace(before, 'someone', 'home')).toBe(true);
  });

  it("is nobody else's, and no other tenant's", () => {
    expect(ownsCheckpointNamespace(before, 'another', 'home')).toBe(false);
    expect(ownsCheckpointNamespace(before, 'someone', 'other')).toBe(false);
  });
});
