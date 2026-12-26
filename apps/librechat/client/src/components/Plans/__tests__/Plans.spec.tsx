import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { TenantAsk } from '~/hooks/useTenantAsks';
import type { Plan } from '~/hooks/usePlans';
import { parsePlanResumed } from '~/components/Chat/Messages/Content/Parts/planResumed';
import { isOfThisChat } from '~/components/Chat/Asks/questionRows';
import ProjectPlans from '../ProjectPlans';
import PlanLine from '../PlanLine';
import store from '~/store';

jest.mock('~/hooks', () => ({
  useLocalize: () => jest.requireActual('~/components/Chat/Initiative/localize.fixture').localize,
}));
const mockAskInProject = jest.fn();
jest.mock('~/hooks/useAskInProject', () => ({
  __esModule: true,
  default: () => mockAskInProject,
}));
const mockAnswer = jest.fn(async () => undefined);
let mockAsks: TenantAsk[] = [];
jest.mock('~/hooks/useTenantAsks', () => ({
  TenantAskError: class extends Error {},
  useTenantAsks: () => ({ asks: mockAsks, answerGate: mockAnswer }),
}));
let mockPlans: Plan[] = [];
const mockAct = jest.fn(async () => undefined);
jest.mock('~/components/Chat/Messages/Content/MarkdownLite', () => ({
  __esModule: true,
  default: ({ content }: { content: string }) => <p>{content}</p>,
}));
jest.mock('~/hooks/usePlans', () => ({
  PlanActionError: class extends Error {},
  isProposalAwaited: () => false,
  isChangeNotMade: () => false,
  isPlanDone: (plan: Plan) => plan.stage === 'filed' || plan.stage === 'dropped',
  usePlans: () => ({ plans: mockPlans, act: mockAct, refetch: jest.fn(), enabled: true }),
}));

const CHAT = '11111111-2222-3333-4444-555555555555';

const plan = (over: Partial<Plan> = {}): Plan => ({
  id: 'plan-0123456789abcdef',
  project: 'p',
  mine: true,
  title: 'Returns from the app',
  goal: 'Return an order from the app.',
  stage: 'asking',
  waitsFor: { kind: 'answers', count: 1 },
  findings: [
    {
      claim: 'The status exists.',
      sources: [{ repository: 'shop/api', commit: 'abc123def456', path: 'status.ts', line: 48 }],
      verified: false,
    },
  ],
  questions: [{ id: 'q1', text: 'Who pays?', options: ['Customer', 'Shop'], optional: false }],
  proposal: null,
  conversationId: CHAT,
  drawings: [],
  updatedAt: '2026-03-02T09:00:00Z',
  ...over,
});

const question: TenantAsk = {
  id: 'gate-1',
  kind: 'gate',
  status: 'pending',
  createdAt: '2026-03-02T09:00:00Z',
  question: 'Who pays?',
  options: ['Customer', 'Shop'],
  profile: null,
  run: null,
  about: {
    v: 1,
    kind: 'plan-question',
    title: 'Who pays?',
    card: 'Returns from the app',
    facts: [{ type: 'plan', id: 'plan-0123456789abcdef', chat: CHAT }],
    links: [],
    answers: [
      { value: 'Customer', label: 'Customer', consequence: 'recommended' },
      { value: 'Shop', label: 'Shop' },
    ],
  },
};

const chat = (projectId: string | null) =>
  render(
    <RecoilRoot
      initializeState={({ set }) =>
        set(store.conversationByIndex(0), {
          conversationId: CHAT,
          chatProjectId: projectId,
        } as never)
      }
    >
      <PlanLine submitting={false} />
    </RecoilRoot>,
  );

const page = () =>
  render(
    <RecoilRoot>
      <MemoryRouter>
        <ProjectPlans projectId="p" />
      </MemoryRouter>
    </RecoilRoot>,
  );

beforeEach(() => {
  mockPlans = [plan()];
  mockAsks = [question];
  mockAnswer.mockClear();
  mockAct.mockClear();
});

it('shows the plan in its chat with its stage, what it waits for and the question, answered there', async () => {
  chat('p');
  const line = screen.getByTestId('plan-line');
  expect(within(line).getByText('Waiting for your answer')).toBeTruthy();
  expect(within(line).getByText('Asks').getAttribute('aria-current')).toBe('step');
  expect(within(line).getByText('Recommended')).toBeTruthy();
  fireEvent.click(within(line).getByRole('button', { name: 'Shop' }));
  expect(mockAnswer).toHaveBeenCalledWith('gate-1', {
    action: 'accept',
    content: { answer: 'Shop' },
  });
});

it('shows nothing in a chat outside a project', () => {
  chat(null);
  expect(screen.queryByTestId('plan-line')).toBeNull();
});

it('draws a plan’s question with its chat and nowhere else in it', () => {
  expect(isOfThisChat(question, CHAT)).toBe(true);
  expect(isOfThisChat(question, 'another')).toBe(false);
  expect(isOfThisChat({ ...question, about: undefined }, undefined)).toBe(false);
});

it('offers to try again a plan that stopped, and says why', () => {
  mockAsks = [];
  mockPlans = [plan({ stage: 'reading', waitsFor: { kind: 'stopped', reason: 'allowance' } })];
  chat('p');
  expect(screen.getByRole('status').textContent).toBe('Stopped: no allowance left');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(mockAct).toHaveBeenCalledWith('plan-0123456789abcdef', 'retry');
});

it('goes on in a new chat of the project where its own is gone, not by trying again', () => {
  mockPlans = [
    plan({ stage: 'asking', voice: 'chat', waitsFor: { kind: 'stopped', reason: 'moved' } }),
  ];
  chat('p');
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Go on in a new chat' }));
  expect(mockAskInProject).toHaveBeenCalledWith(
    'p',
    'Go on with the plan "Returns from the app" (plan-0123456789abcdef).',
    'chat',
  );
});

it('lets a member read another person’s plan on the project page, with nothing to answer or drop', () => {
  mockAsks = [];
  mockPlans = [plan({ mine: false, conversationId: undefined, drawings: undefined })];
  page();
  expect(screen.getByRole('status').textContent).toBe('Waiting for who started it');
  fireEvent.click(screen.getByRole('button', { name: 'Details of Returns from the app' }));
  expect(screen.getByText('The status exists.')).toBeTruthy();
  expect(screen.getByText('shop/api@abc123d status.ts:48')).toBeTruthy();
  expect(screen.getByText('to check')).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Drop the plan' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Customer' })).toBeNull();
});

it('shows nothing on the page of a project with no plan', () => {
  mockPlans = [];
  page();
  expect(screen.queryByTestId('project-plans')).toBeNull();
});

it('draws the turn the head started as the plan going on, and leaves a quoted line to the person', () => {
  const header =
    'Your plan goes on: the person answered. Carry on from what is below, without asking again what is answered.';
  const payload = JSON.stringify({ kind: 'plan_resumed', title: 'Returns from the app' });
  expect(parsePlanResumed(`${header}\n${payload}\n\n- Who pays? => Shop`)).toEqual({
    title: 'Returns from the app',
  });
  expect(parsePlanResumed(`What is this? ${header}\n${payload}`)).toBeNull();
});
