import { isValidName, nameProblem, slugify, sniffFormat, tooLarge } from '../browsers/cookieFile';

describe('browser names', () => {
  it('slugs a friendly name', () => {
    expect(slugify('Work Google')).toBe('work-google');
    expect(slugify('  Café  due ')).toBe('cafe-due');
    expect(slugify('a'.repeat(40))).toHaveLength(32);
  });
  it('flags only what is typed and wrong', () => {
    expect(nameProblem('')).toBeNull();
    expect(nameProblem('Work Google')).toBeNull();
    expect(nameProblem('a')).toBe('length');
    expect(nameProblem('1password')).toBe('start');
    expect(nameProblem('Work/Google')).toBe('chars');
    expect(isValidName('Work Google')).toBe(true);
    expect(isValidName('')).toBe(false);
  });
});

describe('cookie file checks', () => {
  it('checks the size', () => {
    expect(tooLarge(2 * 1024 * 1024)).toBe(false);
    expect(tooLarge(2 * 1024 * 1024 + 1)).toBe(true);
  });
  it('sniffs the format', () => {
    expect(sniffFormat('x.txt', '# Netscape')).toBe('txt');
    expect(sniffFormat('x.txt', '  [{"a":1}]')).toBe('json');
    expect(sniffFormat('cookies.json', 'abc')).toBe('json');
    expect(sniffFormat('cookies', 'abc')).toBe('unknown');
  });
});
