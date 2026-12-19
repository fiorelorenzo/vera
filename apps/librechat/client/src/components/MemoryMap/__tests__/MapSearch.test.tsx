import React from 'react';
import { RecoilRoot } from 'recoil';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import MapSearch from '../MapSearch';
import type { SearchAnswer } from '../types';
import store from '~/store';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});
jest.mock('@librechat/client', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}));

const mockSearch = jest.fn();
jest.mock('../useMemoryMap', () => ({
  MIN_SEARCH_CHARS: 2,
  useMapSearch: (q: string) => mockSearch(q),
}));

const ANSWER: SearchAnswer = {
  themes: [{ id: 'th-aaaaaaaaaa', name: 'Seaview', memories: 14620 }],
  entities: [
    {
      id: 'e-mario',
      name: 'Mario Rossi',
      kind: 'person',
      mentions: 312,
      theme: { id: 'th-aaaaaaaaaa', name: 'Seaview' },
    },
    { id: 'e-loose', name: 'Marina', kind: 'other', mentions: 1, theme: null },
  ],
  memories: [
    {
      id: 'm-1',
      text: 'Mario Rossi ha approvato il piano.',
      type: 'experience',
      at: null,
      theme: { id: 'th-aaaaaaaaaa', name: 'Seaview' },
      entity: { id: 'e-mario', name: 'Mario Rossi' },
    },
  ],
};

function Harness({ onPick }: { onPick: jest.Mock }) {
  const [value, setValue] = React.useState('');
  return <MapSearch value={value} onChange={setValue} onPick={onPick} />;
}

function type(text: string) {
  fireEvent.change(screen.getByRole('combobox'), { target: { value: text } });
  act(() => {
    jest.advanceTimersByTime(300);
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  mockSearch.mockImplementation((q: string) => ({
    data: q.length >= 2 ? ANSWER : undefined,
    isFetching: false,
  }));
});
afterEach(() => jest.useRealTimers());

const renderSearch = () => {
  const onPick = jest.fn();
  render(
    <RecoilRoot initializeState={({ set }) => set(store.lang, 'en-US')}>
      <Harness onPick={onPick} />
    </RecoilRoot>,
  );
  return onPick;
};

describe('the map search', () => {
  it('lists themes, people and things and memories under their own headings once two letters are typed', () => {
    renderSearch();
    type('m');
    expect(screen.queryByRole('listbox')).toBeNull();

    type('mar');
    const options = screen.getAllByRole('option');
    expect(options.map((option) => option.getAttribute('data-kind'))).toEqual([
      'themes',
      'entities',
      'entities',
      'memories',
    ]);
    expect(within(options[0]).getByText('14,620 memories')).toBeInTheDocument();
    expect(within(options[1]).getByText('Seaview, 312 memories')).toBeInTheDocument();
    expect(within(options[2]).getByText('1 memory')).toBeInTheDocument();
    expect(screen.getByText('People and things')).toBeInTheDocument();
  });

  it('flies to the first result on Enter, to the one the arrows chose after them', () => {
    const onPick = renderSearch();
    type('mar');
    const box = screen.getByRole('combobox');

    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onPick).toHaveBeenLastCalledWith({
      kind: 'theme',
      theme: { id: 'th-aaaaaaaaaa', name: 'Seaview', memories: 14620 },
    });

    type('mario');
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onPick).toHaveBeenLastCalledWith({
      kind: 'entity',
      theme: null,
      entity: { id: 'e-loose', name: 'Marina' },
    });
  });

  it('flies to a memory with the theme and entity it sits under, so the map can go down to it', () => {
    const onPick = renderSearch();
    type('mar');
    fireEvent.click(screen.getAllByRole('option')[3]);

    expect(onPick).toHaveBeenCalledWith({
      kind: 'memory',
      memoryId: 'm-1',
      theme: { id: 'th-aaaaaaaaaa', name: 'Seaview' },
      entity: { id: 'e-mario', name: 'Mario Rossi' },
    });
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('closes on Escape without picking, and says when nothing matches', () => {
    const onPick = renderSearch();
    type('mar');
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onPick).not.toHaveBeenCalled();

    mockSearch.mockReturnValue({
      data: { themes: [], entities: [], memories: [] },
      isFetching: false,
    });
    type('zzz');
    fireEvent.focus(screen.getByRole('combobox'));
    expect(screen.getByText('Nothing found.')).toBeInTheDocument();
  });

  it('points the screen reader at the result the arrows are on', () => {
    renderSearch();
    type('mar');
    const box = screen.getByRole('combobox');
    fireEvent.keyDown(box, { key: 'ArrowDown' });

    const active = box.getAttribute('aria-activedescendant');
    expect(active).toBeTruthy();
    expect(document.getElementById(active as string)).toHaveAttribute('aria-selected', 'true');
  });
});
