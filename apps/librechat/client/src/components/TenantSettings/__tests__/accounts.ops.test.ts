import {
  accountName,
  canConnect,
  hasOthers,
  holdersText,
  isEmail,
  offeredServices,
  redirectProblem,
  sameList,
  sortAccounts,
} from '../accounts/ops';
import type { Account } from '../accounts/types';
import { formatReset } from '../usage/model';

const account = (over: Partial<Account> = {}): Account => ({
  id: 'claude-a.json',
  service: 'claude',
  label: 'A',
  email: 'a@example.com',
  state: 'ok',
  addedAt: null,
  mine: false,
  given: false,
  name: null,
  owner: null,
  windows: [],
  ...over,
});

describe('the order of the accounts', () => {
  it("lists the person's own first, then by plan, then a working one before a broken one, then by name", () => {
    const sorted = sortAccounts([
      account({ id: 'x1', service: 'codex', label: 'Z' }),
      account({ id: 'x2', service: 'claude', state: 'error', label: 'A' }),
      account({ id: 'x3', service: 'claude', state: 'ok', label: 'B' }),
      account({ id: 'x4', service: 'claude', state: 'ok', label: 'A' }),
      account({ id: 'x5', service: 'codex', mine: true, label: 'Mine' }),
    ]);
    expect(sorted.map((a) => a.id)).toEqual(['x5', 'x4', 'x3', 'x2', 'x1']);
  });

  it('does not reorder what it was given', () => {
    const input = [account({ id: 'b', label: 'B' }), account({ id: 'a', label: 'A' })];
    sortAccounts(input);
    expect(input.map((a) => a.id)).toEqual(['b', 'a']);
  });

  it("knows an administrator's view by an account that is not theirs", () => {
    expect(hasOthers(undefined)).toBe(false);
    expect(hasOthers({ accounts: [account({ mine: true })] })).toBe(false);
    expect(hasOthers({ accounts: [account({ mine: true }), account()] })).toBe(true);
  });
});

describe('the plans a person may sign in to', () => {
  it('are those a subscription provider of their role names, once each', () => {
    expect(
      offeredServices([
        { kind: 'anthropic' },
        { kind: 'subscription', service: 'codex' },
        { kind: 'subscription', service: 'codex' },
        { kind: 'subscription', service: 'gemini' },
        { kind: 'subscription' },
      ]),
    ).toEqual(['codex']);
    expect(offeredServices(undefined)).toEqual([]);
  });
});

describe('the address a person pastes', () => {
  const page = (query: string) => `http://localhost:54545/callback?${query}`;

  it('is fine when it is an address with a code and the state of this sign-in', () => {
    expect(redirectProblem(page('code=abc&state=s1'), 's1')).toBeNull();
    expect(redirectProblem(`  ${page('code=abc&state=s1')}\n`, 's1')).toBeNull();
    expect(redirectProblem('http://localhost:1455/auth/callback?code=abc', 's1')).toBeNull();
    expect(redirectProblem(page('error=access_denied&state=s1'), 's1')).toBeNull();
  });

  it('says nothing while nothing is typed, and names what is wrong afterwards', () => {
    expect(redirectProblem('', 's1')).toBeNull();
    expect(redirectProblem('   ', 's1')).toBeNull();
    expect(redirectProblem('abc#def', 's1')).toBe('malformed');
    expect(redirectProblem('javascript:alert(1)', 's1')).toBe('malformed');
    expect(redirectProblem('http://localhost:54545/callback', 's1')).toBe('nocode');
    expect(redirectProblem(page('code=abc&state=other'), 's1')).toBe('state');
    expect(redirectProblem(page(`code=${'a'.repeat(5000)}`), 's1')).toBe('malformed');
  });

  it('can be sent only when it is usable', () => {
    expect(canConnect('', 's1')).toBe(false);
    expect(canConnect('nope', 's1')).toBe(false);
    expect(canConnect(page('code=1&state=s1'), 's1')).toBe(true);
  });
});

describe('when a window resets', () => {
  const now = Date.parse('2026-10-23T10:00:00Z');
  it('is relative inside a day, a date after that, and empty when there is none', () => {
    expect(formatReset('2026-10-23T12:00:00Z', now, 'en')).toBe('in 2 hours');
    expect(formatReset('2026-10-23T10:30:00Z', now, 'en')).toBe('in 30 minutes');
    expect(formatReset('2026-10-29T10:00:00Z', now, 'en')).toMatch(/Oct 29/);
    expect(formatReset(null, now, 'en')).toBe('');
    expect(formatReset('later', now, 'en')).toBe('');
  });
});

describe('whom an account is given to', () => {
  it('names who has it to an administrator, who may see that nobody has it', () => {
    const grants = [
      { who: 'a@x.io', models: ['*'] },
      { who: 'role:Sales', models: ['m1'] },
    ];
    const nameOf = (who: string) => (who.startsWith('role:') ? `${who.slice(5)} (role)` : who);
    expect(holdersText({ mine: false, given: false, grants }, nameOf)).toEqual({
      key: 'holders',
      names: 'a@x.io, Sales (role)',
    });
    expect(holdersText({ mine: true, given: true, grants: [] })).toEqual({ key: 'nobody' });
  });

  it('calls an account by the name the administrator gave it, else by its own label or address', () => {
    expect(accountName(account({ name: 'Claude di Seaview', label: 'tech@example.com' }))).toBe(
      'Claude di Seaview',
    );
    expect(accountName(account({ name: '  ', label: 'tech@example.com' }))).toBe(
      'tech@example.com',
    );
    expect(accountName(account({ name: null, label: '', email: 'tech@example.com' }))).toBe(
      'tech@example.com',
    );
  });

  it('tells a person only that it is theirs or given to them', () => {
    expect(holdersText({ mine: true, given: true })).toEqual({ key: 'yours' });
    expect(holdersText({ mine: false, given: true })).toEqual({ key: 'given' });
    expect(holdersText({ mine: false, given: false })).toBeNull();
  });

  it('takes an email and compares two lists of people whatever their order', () => {
    expect(isEmail('ann@example.com')).toBe(true);
    for (const text of ['', 'ann', 'ann@', '@example.com', 'a b@example.com']) {
      expect(isEmail(text)).toBe(false);
    }
    expect(sameList(['a', 'b'], ['b', 'a'])).toBe(true);
    expect(sameList(['a'], ['a', 'b'])).toBe(false);
    expect(sameList([], [])).toBe(true);
  });
});
