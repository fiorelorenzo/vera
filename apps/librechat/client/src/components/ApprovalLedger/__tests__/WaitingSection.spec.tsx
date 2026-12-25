import { MemoryRouter } from 'react-router-dom';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import type { TenantAsk } from '~/hooks/useTenantAsks';
import WaitingSection from '../WaitingSection';

jest.mock('~/hooks', () => ({
  useLocalize: () => jest.requireActual('~/components/Chat/Initiative/localize.fixture').localize,
}));

let mockAsks: TenantAsk[] = [];
let mockAnswered = true;
let mockFailed = false;
let mockWaitingJobIds: string[] = [];
let mockArtifacts: object[] = [];
const mockAnswer = jest.fn(async () => {});

jest.mock('~/hooks/useTenantAsks', () => ({
  ...jest.requireActual('~/hooks/useTenantAsks'),
  useTenantAsks: () => ({
    asks: mockAsks,
    answerGate: mockAnswer,
    answered: mockAnswered,
    failed: mockFailed,
  }),
}));
jest.mock('~/data-provider', () => ({
  useActiveJobs: () => ({ data: { waitingJobIds: mockWaitingJobIds } }),
  useGetStartupConfig: () => ({ data: { artifactsEnabled: true } }),
}));
jest.mock('~/hooks/Nav/useTenantSections', () => () => ({ sees: () => true }));
jest.mock('~/components/PublishedArtifacts/usePublishedArtifacts', () => ({
  usePublishedArtifacts: () => ({ data: { items: mockArtifacts } }),
}));
jest.mock('~/hooks/useBrowserLive', () => ({ useBrowserPanelEnabled: () => true }));

const about = {
  v: 1 as const,
  kind: 'merge' as const,
  title: 'Keep the chosen model',
  facts: [],
  links: [],
  answers: [{ value: 'Merge', label: 'Merge' }],
};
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
const artifact = (slug: string, over: object) => ({
  slug,
  title: `Sketch ${slug}`,
  role: 'owner',
  total: 2,
  answered: 0,
  ...over,
});

function draw() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <WaitingSection />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  jest.spyOn(request, 'get').mockResolvedValue({
    chats: [{ conversationId: 'convo-9', title: 'Price page', tools: ['send_gmail_message'] }],
  });
  mockAsks = [];
  mockAnswered = true;
  mockFailed = false;
  mockWaitingJobIds = [];
  mockArtifacts = [];
  mockAnswer.mockClear();
});

it('says nothing waits when nothing does', () => {
  draw();
  expect(screen.getByRole('status').textContent).toBe('Nothing is waiting for you.');
  expect(screen.queryByTestId('row')).toBeNull();
});

it('claims nothing until its sources have answered, and says when one could not', () => {
  mockAnswered = false;
  const first = draw();
  expect(screen.getByRole('status').textContent).toBe('Checking what waits…');
  first.unmount();

  mockAnswered = true;
  mockFailed = true;
  draw();
  expect(screen.getByRole('status').textContent).toBe('');
  expect(screen.getByRole('alert').textContent).toContain('could not be checked');
});

it('lists and counts what waits, each opening where it is answered', async () => {
  mockAsks = [
    gate('code', { about }),
    gate('machine', {
      from: 'laptop',
      question: 'Restart the server now?\nIt drops the open sessions.',
      options: ['Yes', 'No'],
    }),
    gate('done', { status: 'answered', about }),
  ];
  mockWaitingJobIds = ['convo-9'];
  mockArtifacts = [
    artifact('open', { answered: 1 }),
    artifact('answered', { answered: 2 }),
    artifact('shared', { role: 'reader' }),
    artifact('showcase', { total: 0 }),
  ];
  draw();

  expect(await screen.findByText('4 things are waiting.')).toBeTruthy();
  const chat = await screen.findByRole('link', { name: /Price page/ });
  expect(chat.getAttribute('href')).toBe('/c/convo-9');
  expect(chat.textContent).toContain('waits for your yes: Send gmail message');
  const sketch = screen.getByRole('link', { name: /Sketch open/ });
  expect(sketch.getAttribute('href')).toBe('/artifacts/open');
  expect(sketch.textContent).toContain('1 question to answer');
  const list = screen.getByTestId('row-list');
  expect(within(list).getAllByTestId('row')).toHaveLength(4);
  expect(screen.queryByText(/Sketch answered|Sketch shared|Sketch showcase/)).toBeNull();

  /** A connected machine's question is a row like the others, answered where it opens. */
  const machine = screen.getByRole('button', { name: /Restart the server now\?.*From laptop/ });
  expect(screen.queryByRole('button', { name: 'Yes' })).toBeNull();
  fireEvent.click(machine);
  expect(screen.getByTestId('row-body').textContent).toContain('It drops the open sessions.');
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
  });
  expect(mockAnswer).toHaveBeenCalledWith('machine', {
    action: 'accept',
    content: { answer: 'Yes' },
  });
});

it('opens a password request where its browser is, as its notification does', () => {
  mockAsks = [
    {
      id: 'gate-secret',
      kind: 'password',
      status: 'pending',
      createdAt: '2026-10-01T09:00:00Z',
      profile: 'work',
      host: 'shop.example.test',
      origin: 'https://shop.example.test',
      label: '',
      reason: '',
      title: '',
      initiator: 'worker',
      expiresAt: '2027-10-01T09:00:00Z',
    },
  ];
  draw();

  expect(
    screen.getByRole('link', { name: /Password for shop\.example\.test/ }).getAttribute('href'),
  ).toBe('/c/new?browser=work&ask=gate-secret');
});
