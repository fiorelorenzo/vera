import React, { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import Outside from '../areas/Outside';
import type { AreaProps } from '../areas/types';
import { EMPTY_STAGED } from '../ops';
import type { Staged } from '../ops';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});

const config = {
  features: { outside: true },
  outside: { memory: 'read' },
  servers: [
    { name: 'mail', title: 'Mail' },
    { name: 'sheets', title: 'Sheets' },
    { name: 'hers', owner: 'ada@example.com' },
    { name: 'watch' },
    { name: 'projects', auth: { ref: 'PROJECTS_API_KEY' } },
  ],
  voices: [{ id: 'chat', label: 'Chat' }],
};

let held: Staged = EMPTY_STAGED;

function Area() {
  const [staged, setStaged] = useState<Staged>(EMPTY_STAGED);
  held = staged;
  return (
    <Outside
      {...({
        lang: 'en',
        canWrite: true,
        staged,
        state: { config, ownServices: ['watch'], sendConnectors: ['mail'] },
        onChange: (path: (string | number)[], value: unknown) =>
          setStaged((now) => {
            const edits = { ...now.edits };
            if (value === undefined) delete edits[JSON.stringify(path)];
            else edits[JSON.stringify(path)] = { path, value };
            return { ...now, edits };
          }),
      } as unknown as AreaProps)}
    />
  );
}

const select = (name: string) => screen.getByRole('combobox', { name }) as HTMLSelectElement;
const offered = (name: string) => [...select(name).options].map((option) => option.text);

describe('the area of what may be opened outside', () => {
  it('offers "As today" only where the saved file sets no level, and keeps offering it until the change is saved', async () => {
    render(<Area />);
    expect(offered('Memory')).toEqual(['Closed', 'Read', 'Write']);
    expect(offered('Mail')).toEqual(['As today', 'Closed', 'Read', 'Write', 'Send']);
    expect(select('Mail').value).toBe('');

    await userEvent.selectOptions(select('Mail'), 'send');
    expect(Object.values(held.edits)).toEqual([{ path: ['servers', 0, 'outside'], value: 'send' }]);
    await userEvent.selectOptions(select('Mail'), '');
    expect(held.edits).toEqual({});
  });

  it('lists the connectors of the installation only, and a voice as closed or open', () => {
    render(<Area />);
    expect(screen.queryByRole('combobox', { name: 'hers' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'watch' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'projects' })).toBeNull();
    expect(offered('Sheets')).toEqual(['As today', 'Closed', 'Read', 'Write']);
    expect(offered('Ask Chat')).toEqual(['Closed', 'Open']);
  });
});
