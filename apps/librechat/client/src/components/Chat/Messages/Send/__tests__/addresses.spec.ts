import { parseRecipients } from '../addresses';

describe('the mailboxes of an address field', () => {
  test('splits a comma list inside one header string into separate addresses', () => {
    expect(parseRecipients('a@x.test,b@x.test ; Carol <c@x.test>').map((m) => m.address)).toEqual([
      'a@x.test',
      'b@x.test',
      'c@x.test',
    ]);
    const odd = parseRecipients('not an address, "unterminated <x@y.test>');
    expect(odd.map((m) => m.valid)).toEqual([false, false]);
    expect(odd[1].address).toContain('x@y.test');
  });

  test('reads comments, groups, escaped quotes and a quoted bare string like a header parser', () => {
    const comment = parseRecipients('boss@x.test (also sue@evil.test)');
    expect(comment.map((m) => m.address)).toEqual(['boss@x.test']);
    expect(comment[0].name).toBe('also sue@evil.test');
    expect(comment[0].nameHasAt).toBe(true);

    expect(parseRecipients('Team: a@x.test, b@y.test;').map((m) => [m.address, m.valid])).toEqual([
      ['a@x.test', true],
      ['b@y.test', true],
    ]);
    expect(parseRecipients('undisclosed-recipients:;')).toEqual([]);

    const escaped = parseRecipients('"Say \\"hi, there\\"" <q@x.test>');
    expect(escaped).toHaveLength(1);
    expect(escaped[0].name).toBe('Say "hi, there"');

    const quotedBare = parseRecipients('"a@b.test"');
    expect(quotedBare).toHaveLength(1);
    expect(quotedBare[0].valid).toBe(false);

    const openAngle = parseRecipients('Ann <ann@x.test, evil@y.test');
    expect(openAngle).toHaveLength(1);
    expect(openAngle[0].valid).toBe(false);
    expect(openAngle[0].address).toContain('ann@x.test');
    expect(openAngle[0].address).toContain('evil@y.test');
  });

  test('a hostile display name stays cheap to analyse', () => {
    const hostile = `${'a.'.repeat(60000)}`;
    const started = Date.now();
    const parsed = parseRecipients(`"${hostile}" <a@b.test>, "${'x'.repeat(120000)}" <c@d.test>`);
    expect(parsed).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(1500);
  });
});
