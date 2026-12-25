import { MemoryRouter } from 'react-router-dom';
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import type { TenantAsk } from '~/hooks/useTenantAsks';
import WaitingSection from '../WaitingSection';

jest.mock('~/hooks', () => ({
  useLocalize: () => jest.requireActual('~/components/Chat/Initiative/localize.fixture').localize,
}));

let mockAsks: TenantAsk[] = [];
let mockWaitingJobIds: string[] = [];
let mockArtifacts: object[] = [];

jest.mock('~/hooks/useTenantAsks', () => ({
  ...jest.requireActual('~/hooks/useTenantAsks'),
  useTenantAsks: () => ({ asks: mockAsks, answerGate: jest.fn() }),
}));
jest.mock('~/data-provider', () => ({
  useActiveJobs: () => ({ data: { waitingJobIds: mockWaitingJobIds } }),
  useGetStartupConfig: () => ({ data: { artifactsEnabled: true } }),
}));
jest.mock('~/hooks/Nav/useTenantSections', () => () => ({ sees: () => true }));
jest.mock('~/components/PublishedArtifacts/usePublishedArtifacts', () => ({
  usePublishedArtifacts: () => ({ data: { items: mockArtifacts } }),
}));
/** The cards of the questions that say nothing about themselves are `AskStack`'s, with its own specs. */
jest.mock('../../Chat/Asks/AskStack', () => ({
  __esModule: true,
  default: ({ filter }: { filter: (ask: TenantAsk) => boolean }) => (
    <ul>
      {mockAsks.filter(filter).map((ask) => (
        <li key={ask.id} data-testid="card">
          {ask.id}
        </li>
      ))}
    </ul>
  ),
}));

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
  mockWaitingJobIds = [];
  mockArtifacts = [];
});

it('says nothing waits when nothing does', () => {
  draw();
  expect(screen.getByRole('status').textContent).toBe('Nothing is waiting for you.');
  expect(screen.queryByTestId('row')).toBeNull();
});

it('lists and counts what waits, each opening where it is answered', async () => {
  mockAsks = [
    gate('code', { about }),
    gate('machine', { from: 'laptop' }),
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

  expect(screen.getByRole('status').textContent).toBe('4 things are waiting.');
  const chat = await screen.findByRole('link', { name: /Price page/ });
  expect(chat.getAttribute('href')).toBe('/c/convo-9');
  expect(chat.textContent).toContain('waits for your yes: Send gmail message');
  const sketch = screen.getByRole('link', { name: /Sketch open/ });
  expect(sketch.getAttribute('href')).toBe('/artifacts/open');
  expect(sketch.textContent).toContain('1 question to answer');
  const list = screen.getByTestId('row-list');
  expect(within(list).getAllByTestId('row')).toHaveLength(3);
  expect(screen.queryByText(/Sketch answered|Sketch shared|Sketch showcase/)).toBeNull();
  expect(screen.getAllByTestId('card').map((card) => card.textContent)).toEqual(['machine']);
});
