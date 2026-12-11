import {
  APPROVAL_DECLINED_FOR_MODEL,
  APPROVAL_DECLINED_PREFIX,
  approvalDeclinedReason,
  readApprovalDecline,
} from './approvalDecline';

describe('approvalDeclinedReason', () => {
  it('says the call did not run when the person added nothing', () => {
    for (const note of [undefined, null, '', '   \n']) {
      expect(approvalDeclinedReason(note)).toBe(APPROVAL_DECLINED_FOR_MODEL);
    }
    expect(APPROVAL_DECLINED_FOR_MODEL).toContain('did not run');
  });

  it('never tells the model the call is waiting for an answer', () => {
    for (const reason of [APPROVAL_DECLINED_FOR_MODEL, approvalDeclinedReason('wrong recipient')]) {
      expect(reason).not.toMatch(/not happened yet|waiting|approve to let it through/i);
    }
  });

  it('adds the note after the outcome, never in place of it', () => {
    const reason = approvalDeclinedReason('  wrong recipient, use the work address  ');
    expect(reason.startsWith(APPROVAL_DECLINED_PREFIX)).toBe(true);
    expect(reason).toContain('"wrong recipient, use the work address"');
    expect(reason).not.toBe(APPROVAL_DECLINED_FOR_MODEL);
  });

  it('does not word a no twice when a client already did', () => {
    expect(approvalDeclinedReason(APPROVAL_DECLINED_FOR_MODEL)).toBe(APPROVAL_DECLINED_FOR_MODEL);
    const noted = approvalDeclinedReason('wrong recipient');
    expect(approvalDeclinedReason(noted)).toBe(noted);
  });
});

describe('readApprovalDecline', () => {
  it('knows a stored no, with and without what the person typed', () => {
    expect(readApprovalDecline(`Blocked: ${APPROVAL_DECLINED_FOR_MODEL}`)).toEqual({ note: null });
    expect(readApprovalDecline(`Blocked: ${approvalDeclinedReason('wrong "client"')}`)).toEqual({
      note: 'wrong "client"',
    });
  });

  it('leaves every other result alone, including a call a hook denied', () => {
    expect(readApprovalDecline('Blocked: the guard refused this page')).toBeNull();
    expect(readApprovalDecline('{"ok":true}')).toBeNull();
  });
});
