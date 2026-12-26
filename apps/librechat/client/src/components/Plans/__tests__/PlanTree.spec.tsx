import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TenantAsk } from '~/hooks/useTenantAsks';
import type { Plan, PlanTreeData } from '~/hooks/usePlans';
import { rowOfAsk, isProposal } from '~/components/Chat/Asks/questionRows';
import { parsePlanResumed } from '~/components/Chat/Messages/Content/Parts/planResumed';
import PlanTree from '../PlanTree';

jest.mock('~/hooks', () => ({
  useLocalize: () => jest.requireActual('~/components/Chat/Initiative/localize.fixture').localize,
}));
jest.mock('~/components/Chat/Messages/Content/MarkdownLite', () => ({
  __esModule: true,
  default: ({ content }: { content: string }) => <p>{content}</p>,
}));
jest.mock('~/hooks/usePlans', () => ({
  PlanActionError: class extends Error {},
  isPlanDone: (plan: Plan) => plan.stage === 'filed' || plan.stage === 'dropped',
}));

const tree = (over: Partial<PlanTreeData> = {}): PlanTreeData => ({
  version: 1,
  title: 'Returns from the app',
  beside: 'APP-1',
  project: { title: 'Shop', new: false },
  milestones: [{ id: 'm1', title: 'The customer returns' }],
  cards: [
    { id: 'c1', milestone: 'm1', title: 'Start a return', body: 'From the order.', after: [] },
    { id: 'c2', milestone: 'm1', title: 'Refund it', body: 'When it arrives.', after: ['c1'] },
    {
      id: 'c3',
      milestone: 'm1',
      title: 'List returns',
      body: 'At the till.',
      after: [],
      overlaps: {
        id: 'APP-7',
        title: 'Returns list',
        url: 'https://x.example/7',
        choice: 'update',
      },
    },
  ],
  leftOut: ['Size exchange'],
  removed: [],
  seen: 0,
  ...over,
});

const plan = (over: Partial<Plan> = {}, proposal = tree()): Plan => ({
  id: 'plan-0123456789abcdef',
  project: 'p',
  mine: true,
  title: 'Returns from the app',
  goal: '',
  stage: 'proposed',
  waitsFor: { kind: 'approval' },
  findings: [],
  questions: [],
  proposal,
  updatedAt: '2026-03-02T09:00:00Z',
  ...over,
});

/** The service answers the plan one version on, as after the person's own change. */
const act = jest.fn(async (_id: string, action: string) =>
  action === 'seen' ? undefined : plan({}, tree({ version: 2 })),
);

beforeEach(() => act.mockClear());

it('counts the cards a yes creates and approves the version shown', async () => {
  render(<PlanTree plan={plan()} act={act} />);
  /* The one that repeats an existing card is updated, not created. */
  fireEvent.click(screen.getByRole('button', { name: 'Create 2 cards beside APP-1' }));
  await waitFor(() => expect(act).toHaveBeenCalledWith(plan().id, 'approve', { version: 1 }));
});

it('drops, moves and picks for a card from its row', async () => {
  render(<PlanTree plan={plan()} act={act} />);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Keep Refund it' }));
  expect(act).toHaveBeenCalledWith(plan().id, 'edit', { op: 'drop', card: 'c2', dropped: true });
  fireEvent.click(screen.getByRole('radio', { name: 'Create anyway' }));
  expect(act).toHaveBeenCalledWith(plan().id, 'edit', {
    op: 'choice',
    card: 'c3',
    choice: 'create',
  });
  fireEvent.click(screen.getByRole('button', { name: /Refund it/, expanded: false }));
  fireEvent.click(screen.getByRole('button', { name: 'Move up' }));
  expect(act).toHaveBeenCalledWith(plan().id, 'edit', {
    op: 'move',
    card: 'c2',
    milestone: 'm1',
    before: 'c1',
  });
});

it('sends only the fields of a card the person changed', async () => {
  render(<PlanTree plan={plan()} act={act} />);
  fireEvent.click(screen.getByRole('button', { name: /Start a return/, expanded: false }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Ask for a return' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(act).toHaveBeenCalledWith(plan().id, 'edit', {
      op: 'card',
      card: 'c1',
      title: 'Ask for a return',
    }),
  );
});

it('marks what a redo changed and asks for a look before approving it', () => {
  const view = render(<PlanTree plan={plan()} act={act} />);
  expect(screen.queryByText('Changed')).toBeNull();
  const redone = tree({
    version: 2,
    seen: 1,
    cards: [
      { id: 'c1', milestone: 'm1', title: 'Start a return', after: [], changed: 2 },
      { id: 'c4', milestone: 'm1', title: 'Pick a courier', after: [], added: 2 },
    ],
    removed: [{ id: 'c2', title: 'Refund it', at: 2 }],
  });
  view.rerender(<PlanTree plan={plan({}, redone)} act={act} />);
  expect(screen.getByText('Changed')).toBeTruthy();
  expect(screen.getByText('New')).toBeTruthy();
  expect(screen.getByText('Removed since you last looked: Refund it')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Create/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'I have seen the changes' }));
  expect(screen.getByRole('button', { name: 'Create 2 cards beside APP-1' })).toBeTruthy();
});

it('holds the yes while a change asked for is being made, and says what was asked', () => {
  render(
    <PlanTree
      plan={plan({ waitsFor: { kind: 'turn' }, requests: [{ id: 'r1', text: 'Split it' }] })}
      act={act}
    />,
  );
  expect(screen.getByText('You asked: Split it')).toBeTruthy();
  expect(
    screen.getByRole('button', { name: 'Create 2 cards beside APP-1' }).hasAttribute('disabled'),
  ).toBe(true);
});

it('lets a member read the tree and change nothing', () => {
  render(<PlanTree plan={plan({ mine: false })} act={act} />);
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('radio')).toBeNull();
  expect(screen.queryByRole('button', { name: /Create|Ask for a change|Drop/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Start a return/ }));
  expect(within(screen.getByTestId('plan-tree')).getByText('From the order.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  expect(act).not.toHaveBeenCalled();
});

it('sends a row elsewhere to the plan’s chat, with nothing to answer there', () => {
  const ask = {
    id: 'gate-1',
    kind: 'gate',
    status: 'pending',
    createdAt: '',
    question: 'x',
    options: ['Drop'],
    profile: null,
    run: null,
    about: {
      v: 1,
      kind: 'plan',
      title: 'Returns',
      facts: [{ type: 'plan', id: 'plan-0123456789abcdef', chat: 'chat-1' }],
      links: [],
      answers: [{ value: 'Drop', label: 'Drop' }],
    },
  } satisfies TenantAsk;
  expect(isProposal(ask)).toBe(true);
  const row = rowOfAsk(ask, (key) => key, jest.fn());
  expect([row.actions, row.opens]).toEqual([[], { to: '/c/chat-1' }]);
});

it('says a turn that carries only a change goes on with the change', () => {
  const header =
    'Your plan goes on: the person answered. Carry on from what is below, without asking again what is answered.';
  const said = (answers: number) =>
    parsePlanResumed(
      `${header}\n${JSON.stringify({ kind: 'plan_resumed', title: 'T', answers, changes: 1 })}`,
    )?.change;
  expect([said(0), said(1)]).toEqual([true, undefined]);
});
