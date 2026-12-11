import { isActionableCardButton, isAskToolName, resolveOpenTarget } from './cards';

describe('resolveOpenTarget', () => {
  test.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'data:text/html,<script>1</script>',
    'file:///etc/passwd',
    'http://example.test/page',
    '//example.test/page',
    '\\\\example.test\\share',
    'https://user:secret@example.test/',
    'https://example.test/a b',
    ' https://example.test/',
    'https://',
    '/admin',
    '/c/abc/../../etc',
    '/c/abc?next=//example.test',
    '/approvals/../settings',
    'c/abc',
    '',
  ])('refuses %j', (raw) => {
    expect(resolveOpenTarget(raw)).toBeNull();
  });

  test('refuses what is not a string and an overlong link', () => {
    expect(resolveOpenTarget(undefined)).toBeNull();
    expect(resolveOpenTarget(42)).toBeNull();
    expect(resolveOpenTarget(`https://example.test/${'a'.repeat(2100)}`)).toBeNull();
  });

  test("accepts the head's own paths from the table and https links without credentials", () => {
    expect(resolveOpenTarget('/c/AbC_123-x')).toEqual({ kind: 'path', href: '/c/AbC_123-x' });
    expect(resolveOpenTarget('/approvals')).toEqual({ kind: 'path', href: '/approvals' });
    expect(resolveOpenTarget('/artifacts/weekly-report')).toEqual({
      kind: 'path',
      href: '/artifacts/weekly-report',
    });
    expect(resolveOpenTarget('https://example.test/a?b=1')).toEqual({
      kind: 'link',
      href: 'https://example.test/a?b=1',
      host: 'example.test',
    });
  });
});

describe('isActionableCardButton', () => {
  test('an open button needs a target that passes, a call_tool one needs a tool', () => {
    expect(
      isActionableCardButton({ id: 'b1', effect: 'open', label: 'Go', target: 'javascript:1' }),
    ).toBe(false);
    expect(
      isActionableCardButton({ id: 'b1', effect: 'open', label: 'Go', target: '/approvals' }),
    ).toBe(true);
    expect(isActionableCardButton({ id: 'b1', effect: 'call_tool', label: 'Run' })).toBe(false);
    expect(
      isActionableCardButton({ id: 'b1', effect: 'call_tool', label: 'Run', target: 'send_mail' }),
    ).toBe(true);
  });

  test('an effect outside the list is not actionable: a card has no approve', () => {
    for (const effect of ['approve', 'decline', 'approve_edit', 'respond']) {
      expect(isActionableCardButton({ id: 'b1', effect: effect as 'reply', label: 'x' })).toBe(
        false,
      );
    }
  });
});

describe('isAskToolName', () => {
  test('is the question and the card, and nothing else', () => {
    expect(isAskToolName('ask_user_question')).toBe(true);
    expect(isAskToolName('present_card')).toBe(true);
    expect(isAskToolName('send_mail_mcp_x')).toBe(false);
    expect(isAskToolName(undefined)).toBe(false);
  });
});
