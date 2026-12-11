import { createStore } from 'jotai';
import type { DuringRunAction } from '~/hooks/Chat/contract';

/** The atom reads the stored choice when the module loads, so each reading loads it afresh. */
function read(stored: string | null): DuringRunAction {
  localStorage.clear();
  if (stored != null) {
    localStorage.setItem('duringRunDefaultAction', stored);
  }
  let value: DuringRunAction = 'steer';
  jest.isolateModules(() => {
    const { duringRunActionAtom } = jest.requireActual('./duringRun');
    value = createStore().get(duringRunActionAtom);
  });
  return value;
}

describe('duringRunDefaultAction', () => {
  it('queues for a person who never chose, without storing that default', () => {
    expect(read(null)).toBe('queue');
    expect(localStorage.getItem('duringRunDefaultAction')).toBeNull();
  });

  it('keeps a person who chose to add to the answer in progress', () => {
    expect(read('"steer"')).toBe('steer');
  });
});
