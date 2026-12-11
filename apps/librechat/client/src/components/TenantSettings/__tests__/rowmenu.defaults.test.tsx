import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { RowMenu } from '../RowMenu';
import { effectiveDefaultLanguage } from '../areas/General';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string>) =>
      (strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m, name) => values?.[name] ?? ''),
  };
});

describe('the language Impostazioni shows as the default (LOR-1062)', () => {
  it.each([
    ['it-IT', ['it-IT'], 'it'],
    ['en', ['en', 'it'], 'en'],
    [undefined, ['it-IT', 'en'], 'it'],
    [undefined, [], 'en'],
    ['fr-FR', ['fr-FR'], 'en'],
  ])('reads %s with %j supported as %s', (named, supported, want) => {
    expect(effectiveDefaultLanguage(named, supported)).toBe(want);
  });
});

describe('the row menu (LOR-1063)', () => {
  it('is named for its row and does nothing until an item is chosen, a removal standing apart in red', () => {
    const remove = jest.fn();
    const test = jest.fn();
    render(
      <RowMenu
        subject="fiorelorenzo/assistant"
        items={[
          { id: 'test', label: 'Check', onSelect: test },
          { id: 'remove', label: 'Remove', destructive: true, onSelect: remove },
        ]}
      />,
    );
    const trigger = screen.getByRole('button', { name: 'More actions for fiorelorenzo/assistant' });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    expect(remove).not.toHaveBeenCalled();
    const item = screen.getByRole('menuitem', { name: 'Remove' });
    expect(item.getAttribute('data-variant')).toBe('destructive');
    expect(screen.getAllByRole('separator')).toHaveLength(1);
    fireEvent.click(item);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(test).not.toHaveBeenCalled();
  });

  it('draws nothing for a row with no secondary action', () => {
    const { container } = render(<RowMenu subject="x" items={[]} />);
    expect(container.firstChild).toBeNull();
  });
});
