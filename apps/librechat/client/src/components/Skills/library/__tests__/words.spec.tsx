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
    voiceName: (id) => id,
    machineName: (id) => named.find((machine) => machine.id === id)?.name ?? id,
  };
};

const reach = (machines: string[]) => ({ voices: [], agents: true, machines });

describe('the machines a skill reaches', () => {
  it('names a machine listed twice once', () => {
    const directory = directoryOf([{ id: 'homebase', name: 'homebase' }]);

    expect(reachWords(translate, reach(['homebase', 'homebase']), directory)).toBe(
      'Machine agents · only on homebase',
    );
  });

  it('names once a machine reached by an earlier id and by its current one', () => {
    const directory = directoryOf([{ id: 'homebase-2', name: 'homebase' }]);

    expect(reachWords(translate, reach(['homebase', 'homebase-2']), directory)).toBe(
      'Machine agents · only on homebase',
    );
  });

  it('tells two machines of one name apart', () => {
    const directory = directoryOf([
      { id: 'homebase', name: 'homebase', hostname: 'attic' },
      { id: 'homebase-2', name: 'homebase', hostname: 'cellar' },
    ]);

    expect(reachWords(translate, reach(['homebase', 'homebase-2']), directory)).toBe(
      'Machine agents · only on homebase (attic), homebase (cellar)',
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

    expect(container).toHaveTextContent('written by an agent on homebase');
    expect(container).toHaveTextContent('last changed by an agent on homebase');
  });
});
