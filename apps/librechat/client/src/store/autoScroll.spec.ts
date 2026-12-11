import { createStore } from 'jotai';

/** The atom reads storage when its module loads, so each case loads a fresh copy after seeding storage. */
function readPreference(stored: string | null) {
  localStorage.clear();
  if (stored != null) {
    localStorage.setItem('autoScroll', stored);
  }
  let value: boolean | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { autoScrollAtom } = require('./autoScroll');
    value = createStore().get(autoScrollAtom);
  });
  return value;
}

describe('autoScrollAtom', () => {
  it('reads as on for a person who never chose, without storing that default', () => {
    expect(readPreference(null)).toBe(true);
    expect(localStorage.getItem('autoScroll')).toBeNull();
  });

  it('keeps a deliberate off', () => {
    expect(readPreference('false')).toBe(false);
  });

  it('keeps a deliberate on', () => {
    expect(readPreference('true')).toBe(true);
  });
});
