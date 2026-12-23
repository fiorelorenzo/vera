import { destinationOptions, shownDestination } from '../destinations';
import type { Directory } from '../directory';

const directoryOf = (...ids: string[]): Directory => ({
  ready: true,
  voices: [],
  machines: ids.map((id) => ({ id, name: id })),
  machinesKnown: true,
  voiceName: (id) => id,
  machineName: (id) => id,
});

const values = (directory: Directory) =>
  destinationOptions((key) => key, directory).map((option) => option.value);

describe('where the skills can be filtered by', () => {
  const always = ['everywhere', 'voices', 'agents'];

  it('lists a computer on its own only when there are two or more', () => {
    expect(values(directoryOf())).toEqual(always);
    expect(values(directoryOf('homebase'))).toEqual(always);
    expect(values(directoryOf('homebase', 'attic'))).toEqual([
      ...always,
      'machine:homebase',
      'machine:attic',
    ]);
  });

  it('reads a computer that is no longer offered as the coding tools', () => {
    expect(shownDestination('machine:homebase', directoryOf('homebase'))).toBe('agents');
    expect(shownDestination('machine:gone', directoryOf('homebase', 'attic'))).toBe('agents');
    expect(shownDestination('machine:attic', directoryOf('homebase', 'attic'))).toBe(
      'machine:attic',
    );
    expect(shownDestination('voices', directoryOf())).toBe('voices');
  });
});
