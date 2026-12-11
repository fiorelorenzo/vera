import { endKind, holderName, keyGroups, revokedBy } from '../access/model';
import type { AccessAnswer, LeaseRow } from '../access/api';

const lease = (over: Partial<LeaseRow> = {}): LeaseRow => ({
  id: 'ls_a',
  secret: 'deploy-token',
  holder: { kind: 'run', person: 'ada@example.com', run: 'LOR-1', runId: 'run_1' },
  issuedAt: '2026-12-05T10:00:00.000Z',
  endedAt: null,
  endReason: null,
  endedBy: null,
  uses: 0,
  lastUsedAt: null,
  state: 'active',
  ...over,
});

describe('the Access views’ rules', () => {
  it('words who ended a revoked lease from the labels the service writes, and says "revoked" for any other', () => {
    expect(revokedBy('settings')).toBe('settings');
    expect(revokedBy('run ended')).toBe('run_ended');
    expect(revokedBy('approval withdrawn')).toBe('approval');
    expect(revokedBy('grant withdrawn')).toBe('grant');
    expect(revokedBy('someone@example.com')).toBe('operator');
    expect(revokedBy(null)).toBe('operator');
  });

  it('names where a lease was held by the kind of holder', () => {
    expect(holderName({ kind: 'run', person: 'a@b.c', run: 'LOR-1' })).toEqual({
      kind: 'run',
      name: 'LOR-1',
    });
    expect(holderName({ kind: 'machine', person: 'a@b.c', machine: 'desktop-2' })).toEqual({
      kind: 'machine',
      name: 'desktop-2',
    });
    expect(holderName({ kind: 'job', person: 'a@b.c', job: 'nightly' })).toEqual({
      kind: 'job',
      name: 'nightly',
    });
  });

  it('groups the rows under the keys of the service’s summary, most recently used first, refusals included', () => {
    const refused = {
      id: null,
      refused: true,
      secret: 'team-ssh',
      holder: { kind: 'job', person: 'bob@example.com', job: 'j' },
      at: '2026-12-05T11:00:00.000Z',
      action: 'lease.issue',
      reason: 'not granted',
    } as const;
    const answer: AccessAnswer = {
      rows: [lease(), lease({ id: 'ls_b', secret: 'team-ssh' }), refused],
      keys: {},
      summary: {
        secrets: [
          {
            secret: 'team-ssh',
            leases: 1,
            uses: 0,
            refused: 1,
            last: '2026-12-05T11:00:00.000Z',
            people: ['bob@example.com', 'ada@example.com'],
          },
          {
            secret: 'deploy-token',
            leases: 1,
            uses: 0,
            refused: 0,
            last: '2026-12-05T10:00:00.000Z',
            people: ['ada@example.com'],
          },
        ],
        people: [],
      },
      truncated: false,
    };
    const groups = keyGroups(answer);
    expect(groups.map((group) => [group.secret, group.rows.length])).toEqual([
      ['team-ssh', 2],
      ['deploy-token', 1],
    ]);
    expect(endKind(refused)).toBe('refused');
    expect(endKind(lease({ state: 'revoked' }))).toBe('revoked');
  });
});
