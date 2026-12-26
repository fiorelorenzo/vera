import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { renderHook, waitFor } from '@testing-library/react';
import { useMatters, useOpenMatter } from '../matterRows';
import temporaryStore from '~/store/temporary';

let mockEnabled = true;
let mockAnswer: unknown;
let mockFailed = false;
let mockTyped = '';
let mockFetched: unknown;
const mockRefetch = jest.fn(async () => {
  mockAnswer = mockFetched ?? mockAnswer;
});
const mockQuery = jest.fn((_enabled: boolean) => ({
  data: mockAnswer,
  isError: mockFailed,
  refetch: mockRefetch,
}));
jest.mock('~/Providers/ChatFormContext', () => ({
  useChatFormContext: () => ({ getValues: () => mockTyped }),
}));
jest.mock('~/data-provider/Initiative/matters', () => ({
  useMattersQuery: (enabled: boolean) => mockQuery(enabled),
  useMatterAction: () => ({ mutateAsync: jest.fn() }),
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { initiativeEnabled: mockEnabled } }),
}));
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ isAuthenticated: true }),
  useLocalize: () => jest.requireActual('../localize.fixture').localize,
}));

const row = {
  id: 'a',
  voice: 'acme',
  title: 'Call at eleven',
  summary: 'Acme wants the figures.',
  work: [],
  sources: [],
};
beforeEach(() => {
  mockEnabled = true;
  mockFailed = false;
  mockTyped = '';
  mockFetched = undefined;
  mockQuery.mockClear();
  mockAnswer = { line: null, rows: [row], checked: [] };
});

const draw = <T,>(hook: () => T, { temporary = false, at = '/c/new' } = {}) =>
  renderHook(hook, {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <RecoilRoot initializeState={({ set }) => set(temporaryStore.isTemporary, temporary)}>
        <MemoryRouter initialEntries={[at]}>{children}</MemoryRouter>
      </RecoilRoot>
    ),
  });

it('asks and answers nothing in a temporary chat or where the rounds are off', () => {
  expect(draw(useMatters).result.current).toBe(mockAnswer);
  expect(draw(useMatters, { temporary: true }).result.current).toBeUndefined();
  expect(mockQuery).toHaveBeenLastCalledWith(false);
  mockEnabled = false;
  expect(draw(useMatters).result.current).toBeUndefined();
  expect(mockQuery).toHaveBeenLastCalledWith(false);
});

it("turns a matter's id in the address into its words, for the composer", () => {
  const { result } = draw(
    () => {
      useOpenMatter();
      return useLocation().search;
    },
    { at: '/c/new?spec=acme&matter=a' },
  );
  const params = new URLSearchParams(result.current);
  expect(params.get('matter')).toBeNull();
  expect(params.get('spec')).toBe('acme');
  expect(params.get('prompt')).toContain('Acme wants the figures.');
});

it('writes nothing over what the person typed, and forgets the request once the read failed', () => {
  const open = () =>
    draw(
      () => {
        useOpenMatter();
        return useLocation().search;
      },
      { at: '/c/new?spec=acme&matter=a' },
    );
  mockTyped = 'my own words';
  expect(new URLSearchParams(open().result.current).get('prompt')).toBeNull();

  mockTyped = '';
  mockFailed = true;
  const read = mockAnswer;
  mockAnswer = undefined;
  const failed = open();
  mockFailed = false;
  mockAnswer = read;
  failed.rerender();
  expect(new URLSearchParams(failed.result.current).get('prompt')).toBeNull();
});

it('finds a matter grouped under another, and one the kept list did not have yet', async () => {
  const open = (id: string) =>
    draw(
      () => {
        useOpenMatter();
        return useLocation().search;
      },
      { at: `/c/new?spec=acme&matter=${id}` },
    );
  mockAnswer = {
    line: null,
    rows: [{ ...row, also: [{ ...row, id: 'b', summary: 'The grouped one.' }] }],
    checked: [],
  };
  expect(new URLSearchParams(open('b').result.current).get('prompt')).toContain('The grouped one.');
  mockFetched = {
    line: null,
    rows: [{ ...row, id: 'c', summary: 'Arrived since.' }],
    checked: [],
  };
  const { result } = open('c');
  await waitFor(() =>
    expect(new URLSearchParams(result.current).get('prompt')).toContain('Arrived since.'),
  );
});
