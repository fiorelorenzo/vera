import React from 'react';
import { RecoilRoot } from 'recoil';
import { fireEvent, render, screen } from '@testing-library/react';
import MemoryDetailBody from '../MemoryDetailBody';
import type { MemoryDetail } from '../types';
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
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}));
jest.mock('~/components/Loading', () => ({ Loading: () => <div data-testid="loading" /> }));
jest.mock('~/components/TenantSettings/RowMenu', () => ({
  RowMenu: ({ items }: { items: { id: string; label: string; onSelect: () => void }[] }) => (
    <>
      {items.map((one) => (
        <button key={one.id} type="button" onClick={one.onSelect}>
          {one.label}
        </button>
      ))}
    </>
  ),
}));
const mockMemory = jest.fn();
jest.mock('../useMemoryMap', () => ({ useMapMemory: () => mockMemory() }));

const detail: MemoryDetail = {
  id: 'm-1',
  text: 'The boiler is serviced every October.',
  type: 'world',
  tags: ['project:homebase', 'client:acme'],
  invalidated: false,
  edited: false,
  redacted: true,
  at: '2026-03-02T09:00:00.000Z',
  removable: true,
  theme: { id: 'th-aaaaaaaaaa', name: 'House' },
  provenance: {
    kind: 'document',
    documentId: '67ae9333-c7ff-4626-a83e-cccc1316d808',
    context: 'general',
    retainedAt: '2026-04-05T10:00:00.000Z',
  },
};

const onRemove = jest.fn();
const onClose = jest.fn();
const closest = <p>{'closest'}</p>;
const show = () =>
  render(
    <RecoilRoot initializeState={({ set }) => set(store.lang, 'en-US')}>
      <MemoryDetailBody
        id="m-1"
        project={{ name: 'homebase', colour: 'rgb(var(--series-1))' }}
        onRemove={onRemove}
        onClose={onClose}
      >
        {closest}
      </MemoryDetailBody>
    </RecoilRoot>,
  );

it('says everything about the memory: its words, then where it sits, when and from where, its flags, then what is near', () => {
  mockMemory.mockReturnValue({ data: detail, isLoading: false, isError: false });
  show();

  const text = screen.getByTestId('memory-detail').textContent ?? '';
  const inOrder = [
    'The boiler is serviced every October.',
    'Projecthomebase',
    'ThemeHouse',
    'LabelsClient: Acme',
    'When',
    'Saved',
    'Source',
    'note 67ae9333',
    'Sensitive value redacted',
    'closest',
  ].map((part) => text.indexOf(part));
  expect(inOrder).not.toContain(-1);
  expect(inOrder).toEqual([...inOrder].sort((a, b) => a - b));

  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  expect(onRemove).toHaveBeenCalledWith(detail);
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(onClose).toHaveBeenCalled();
});

it('can be closed while the memory is still on its way', () => {
  mockMemory.mockReturnValue({ data: undefined, isLoading: true, isError: false });
  show();

  expect(screen.getByTestId('loading')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
});

it('shows the facts written after the sentence as rows, and drops a "When" that only repeats the record', () => {
  const text =
    'The kettle is descaled every month. | When: 2026-03-02 | Where: the kitchen | Involving: Sam, Ada | It keeps the taste';
  mockMemory.mockReturnValue({ data: { ...detail, text }, isLoading: false, isError: false });
  show();

  expect(screen.getByTestId('memory-detail-text').textContent).toBe(
    'The kettle is descaled every month.',
  );
  const rows = screen.getByTestId('memory-detail').textContent ?? '';
  expect(rows).toContain('Wherethe kitchen');
  expect(rows).toContain('InvolvingSam, Ada');
  expect(rows).toContain('WhyIt keeps the taste');
  expect(rows).not.toContain('2026-03-02');
  expect(rows).not.toContain('|');
});

it('keeps the date of the record beside a "When" that says more', () => {
  const text = 'The kettle is descaled every month. | When: as of March';
  mockMemory.mockReturnValue({ data: { ...detail, text }, isLoading: false, isError: false });
  show();

  const rows = screen.getByTestId('memory-detail');
  const date = rows.querySelector(`time[dateTime="${detail.at}"]`);
  expect(date).toBeInTheDocument();
  expect(rows.textContent).toContain(`When${date?.textContent}as of March`);
});
