import { isUnseenRun, runDuration, runReason } from '../runs';

const en = ((key: string, values?: Record<string, string>) => {
  const text: Record<string, string> = {
    com_ui_schedule_reason_error: 'error',
    com_ui_schedule_reason_balance: 'balance',
    com_ui_schedule_reason_overlap: 'overlap',
    com_ui_schedule_reason_interrupted: 'interrupted',
    com_ui_schedule_reason_approval: 'approval',
    com_ui_schedule_mcp_unavailable: 'unavailable',
    com_ui_schedule_mcp_reauth: 'sign in again',
  };
  return (text[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m, name) => values?.[name] ?? '');
}) as unknown as Parameters<typeof runReason>[1];

describe('runReason', () => {
  it('names the connector that broke a run, in words, and never shows the operator’s text', () => {
    expect(
      runReason(
        {
          status: 'error',
          mcp: [
            { server: 'gmail', status: 'mcp_unavailable' },
            { server: 'notion', status: 'ready' },
            { server: 'linear', status: 'mcp_reauth_required' },
          ],
        },
        en,
      ),
    ).toBe('gmail: unavailable; linear: sign in again');
  });

  it('points a plain failure at the chat, and gives a reason for each way a run ends without a result', () => {
    expect(runReason({ status: 'error' }, en)).toBe('error');
    expect(runReason({ status: 'skipped_balance' }, en)).toBe('balance');
    expect(runReason({ status: 'skipped_overlap' }, en)).toBe('overlap');
    expect(runReason({ status: 'interrupted' }, en)).toBe('interrupted');
    expect(runReason({ status: 'requires_action' }, en)).toBe('approval');
  });

  it('gives no reason to a run that gave a result or is still going', () => {
    expect(runReason({ status: 'success' }, en)).toBeNull();
    expect(runReason({ status: 'started' }, en)).toBeNull();
  });
});

describe('runDuration', () => {
  it.each([
    [12_000, '12 s'],
    [400, '1 s'],
    [65_000, '1 min 5 s'],
    [120_000, '2 min'],
    [undefined, null],
  ])('reads %s ms as %s', (ms, want) => {
    expect(runDuration(ms)).toBe(want);
  });
});

describe('isUnseenRun', () => {
  const seenAt = new Date('2026-12-01T00:00:00Z').getTime();
  it('counts a result that settled after the baseline and none that settled before it', () => {
    expect(isUnseenRun({ status: 'success', settledAt: '2026-12-01T08:00:00Z' }, seenAt)).toBe(
      true,
    );
    expect(isUnseenRun({ status: 'error', settledAt: '2026-11-30T08:00:00Z' }, seenAt)).toBe(false);
  });

  it('dates a run that waits on an approval by when it started, since it has no end', () => {
    expect(
      isUnseenRun({ status: 'requires_action', firedAt: '2026-12-01T08:00:00Z' }, seenAt),
    ).toBe(true);
  });

  it('never counts a skipped occurrence or a run still going: neither leaves a result to open', () => {
    expect(
      isUnseenRun({ status: 'skipped_balance', settledAt: '2026-12-02T08:00:00Z' }, seenAt),
    ).toBe(false);
    expect(isUnseenRun({ status: 'started', firedAt: '2026-12-02T08:00:00Z' }, seenAt)).toBe(false);
  });
});
