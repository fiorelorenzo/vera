import { RecoilRoot, useRecoilValue } from 'recoil';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TenantAsk } from '~/hooks/useTenantAsks';
import ChatQuestions from '../ChatQuestions';
import store from '~/store';

jest.mock('~/hooks', () => ({
  useLocalize: () => jest.requireActual('~/components/Chat/Initiative/localize.fixture').localize,
}));
let mockAsks: TenantAsk[] = [];
jest.mock('~/hooks/useTenantAsks', () => ({
  useTenantAsks: () => ({ asks: mockAsks }),
}));
let mockBrowserPanel = true;
jest.mock('~/hooks/useBrowserLive', () => ({ useBrowserPanelEnabled: () => mockBrowserPanel }));
jest.mock('../AskStack', () => ({
  __esModule: true,
  default: ({ scope }: { scope: string }) => <div data-testid={`stack-${scope}`} />,
}));
jest.mock('../../Code/FiledCards', () => () => <div data-testid="filed" />);

const gate = (id: string, over: object = {}): TenantAsk => ({
  id,
  kind: 'gate',
  status: 'pending',
  createdAt: '2026-10-01T09:00:00Z',
  question: id,
  options: [],
  profile: null,
  run: null,
  ...over,
});
const about = {
  v: 1 as const,
  kind: 'merge' as const,
  title: 't',
  facts: [],
  links: [],
  answers: [],
};

function Slot() {
  return <div data-testid="slot">{useRecoilValue(store.rightPanel) ?? 'none'}</div>;
}
const draw = (started: boolean) =>
  render(
    <RecoilRoot>
      <Slot />
      <ChatQuestions started={started} />
    </RecoilRoot>,
  );

beforeEach(() => {
  mockAsks = [];
  mockBrowserPanel = true;
});

it('adds one line to a chat that has begun, with how many wait, and opens them in the panel', () => {
  mockAsks = [gate('a', { about }), gate('b', { about }), gate('c', { status: 'answered', about })];
  draw(true);

  expect(screen.getByRole('status').textContent).toBe('2 questions from Vera Code');
  expect(screen.queryByTestId('stack-unscoped')).toBeNull();
  expect(screen.queryByTestId('filed')).toBeNull();

  const open = screen.getByRole('button', { name: 'Open: 2 questions from Vera Code' });
  expect(open.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(open);
  expect(screen.getByTestId('slot').textContent).toBe('questions');
  expect(open.getAttribute('aria-expanded')).toBe('true');

  fireEvent.click(open);
  expect(screen.getByTestId('slot').textContent).toBe('none');
});

it('names no asker when not every question is Vera Code’s, and shows no line when none waits', () => {
  mockAsks = [gate('a', { about }), gate('machine')];
  const first = draw(true);
  expect(screen.getByRole('status').textContent).toBe('2 questions are waiting for you');
  first.unmount();

  mockAsks = [gate('done', { status: 'answered' })];
  draw(true);
  expect(screen.queryByRole('button')).toBeNull();
});

it('keeps a password request a card where there is no browser panel to show it', () => {
  mockBrowserPanel = false;
  draw(true);
  expect(screen.getByTestId('stack-passwords')).toBeTruthy();
});

it('leaves the new chat screen as it was', () => {
  mockAsks = [gate('a', { about })];
  draw(false);
  expect(screen.getByTestId('stack-unscoped')).toBeTruthy();
  expect(screen.getByTestId('filed')).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});
