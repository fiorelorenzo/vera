import '@testing-library/jest-dom';
import { render } from '@testing-library/react';
import en from '~/locales/en/translation.json';
import { namedApart } from '../directory';
import type { Directory } from '../directory';
import { Provenance } from '../Provenance';
import { reachWords } from '../words';

const translate = (key: string, values: Record<string, string | number> = {}) =>
  ((en as Record<string, string>)[key] ?? key).replace(
    /\{\{(\w+)\}\}/g,
    (_match: string, name: string) => String(values[name] ?? ''),
  );

jest.mock('~/hooks', () => ({ useLocalize: () => translate }));

const directoryOf = (
  machines: Array<{ id: string; name: string; hostname?: string | null }>,
): Directory => {
  const named = namedApart(machines);
  return {
    ready: true,
    voices: [],
    machines: named,
    machinesKnown: true,
    voiceName: (id) => id,
    machineName: (id) => named.find((machine) => machine.id === id)?.name ?? id,
  };
};

const reach = (machines: string[]) => ({ voices: [], agents: true, machines });

describe('the machines a skill reaches', () => {
  const two = [
    { id: 'homebase', name: 'homebase' },
    { id: 'attic', name: 'attic' },
  ];

  it('names a machine listed twice once', () => {
    expect(reachWords(translate, reach(['homebase', 'homebase']), directoryOf(two))).toBe(
      'Coding tools · only on homebase',
    );
  });

  it('calls a skill narrowed to the only computer there is just coding tools', () => {
    const directory = directoryOf([{ id: 'homebase', name: 'homebase' }]);

    expect(reachWords(translate, reach(['homebase']), directory)).toBe('Coding tools');
    expect(reachWords(translate, reach(['old-attic', 'homebase']), directory)).toBe('Coding tools');
  });

  it('never shows the id of a disconnected computer, and says when nobody is left', () => {
    const directory = directoryOf(two);

    expect(reachWords(translate, reach(['old-attic', 'attic']), directory)).toBe(
      'Coding tools · only on attic',
    );
    expect(reachWords(translate, reach(['old-attic']), directory)).toBe(
      'Reaches nobody now: only on a disconnected computer',
    );
    expect(reachWords(translate, { ...reach(['old-attic']), voices: 'all' }, directory)).toBe(
      'Voices · Coding tools only on a disconnected computer',
    );
  });

  it('claims nothing is disconnected while the computers cannot be read', () => {
    const directory = { ...directoryOf([]), machinesKnown: false };

    expect(reachWords(translate, reach(['old-attic']), directory)).toBe(
      'Coding tools · only on some computers',
    );
  });

  it('tells two machines of one name apart', () => {
    const directory = directoryOf([
      { id: 'homebase', name: 'homebase', hostname: 'attic' },
      { id: 'homebase-2', name: 'homebase', hostname: 'cellar' },
    ]);

    expect(reachWords(translate, reach(['homebase', 'homebase-2']), directory)).toBe(
      'Coding tools · only on homebase (attic), homebase (cellar)',
    );
  });
});

describe('a change by an agent with no known name', () => {
  it('says an agent did it, with no empty slot', () => {
    const { container } = render(
      <Provenance
        origin={{ key: 'authored' }}
        directory={directoryOf([{ id: 'homebase', name: 'homebase' }])}
        entries={[
          {
            commit: 'b',
            op: 'update',
            actor: 'agent:owner/homebase/unknown',
            at: '2026-12-01T10:00:00.000Z',
          } as never,
          {
            commit: 'a',
            op: 'create',
            actor: 'agent:owner/homebase/',
            at: '2026-11-01T10:00:00.000Z',
          } as never,
        ]}
      />,
    );

    expect(container).toHaveTextContent('written by a coding tool on homebase');
    expect(container).toHaveTextContent('last changed by a coding tool on homebase');
  });
});
