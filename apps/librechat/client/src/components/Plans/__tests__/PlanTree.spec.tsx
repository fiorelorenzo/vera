import { RecoilRoot } from 'recoil';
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
  isChangeNotMade: jest.requireActual('~/hooks/usePlans').isChangeNotMade,
  usePlans: () => ({ plans: mockWhole }),
}));
/** The plan as read by itself, with its cards' texts; none while it is on its way. */
let mockWhole: Plan[] = [];

const tree = (over: Partial<PlanTreeData> = {}): PlanTreeData => ({
  version: 1,
  title: 'Returns from the app',
  target: { tracker: 'linear', name: 'Shop', cannot: ['estimates'] },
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
  action === 'seen' ? undefined : { ...plan({}, tree({ version: 2 })), edited: true },
);

beforeEach(() => {
  mockWhole = [];
  act.mockClear();
});

it('says where the cards go and what the tracker cannot hold', () => {
  render(<PlanTree plan={plan()} act={act} />);
  expect(screen.getByText('Goes in Shop on Linear.')).toBeTruthy();
  expect(screen.getByText('It holds no points: they are written on each card.')).toBeTruthy();
});

it('shows what was filed and read back, and offers to take it back', async () => {
  const [first, second, third] = tree().cards;
  const filed = tree({
    decision: 'create',
    cards: [{ ...first, created: 'APP-2' }, { ...second, created: 'APP-3' }, third],
    filing: {
      target: { tracker: 'linear', name: 'Shop', cannot: [] },
      total: { create: 2, update: 1 },
      milestones: 1,
      cards: { c1: { key: 'APP-2', url: 'https://x.example/2' }, c2: { key: 'APP-3' } },
      updated: { c3: { key: 'APP-7' } },
      diff: [{ card: 'c2', key: 'APP-3', what: 'differs', fields: ['estimate'] }],
      finishedAt: 1,
      undoUntil: Date.now() + 60_000,
    },
  });
  render(<PlanTree plan={plan({ stage: 'filed', waitsFor: null }, filed)} act={act} />);
  expect(
    screen.getByText('Cards created: 2, updated: 1, with order and dependencies'),
  ).toBeTruthy();
  expect(screen.getByText('APP-3 Refund it: points differ')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'APP-2' }).getAttribute('href')).toBe(
    'https://x.example/2',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  await waitFor(() => expect(act).toHaveBeenCalledWith(plan().id, 'undo', undefined));
});

it('says what stopped a filing and what is still missing', () => {
  const stopped = tree({
    decision: 'create',
    filing: {
      target: { tracker: 'linear', name: 'Shop', cannot: [] },
      total: { create: 2, update: 1 },
      milestones: 1,
      cards: { c1: { key: 'APP-2' } },
      updated: {},
      diff: [],
      failed: { code: 'sign_in', reason: 'Sign in again.', card: 'c2', step: 'card' },
    },
  });
  render(
    <PlanTree
      plan={plan({ stage: 'filing', waitsFor: { kind: 'stopped', reason: 'filing' } }, stopped)}
      act={act}
    />,
  );
  expect(screen.getByRole('alert').textContent).toContain(
    'Stopped at Refund it. Sign in to Linear to create them.',
  );
  expect(screen.getByRole('alert').textContent).toContain('Still missing: Refund it, List returns');
});

it('says what a card on the board is to the new one, and the day it was done', () => {
  const done = tree();
  done.cards[2].overlaps = {
    ...done.cards[2].overlaps!,
    relation: 'touches',
    why: 'The same list',
    closedAt: '2026-02-03T10:00:00Z',
  };
  render(
    <RecoilRoot>
      <PlanTree plan={plan({}, done)} act={act} />
    </RecoilRoot>,
  );
  expect(screen.getByText(/Touches:/)).toBeInTheDocument();
  expect(screen.getByText(/done on Feb 3/)).toBeInTheDocument();
  expect(screen.getByText('The same list')).toBeInTheDocument();
});

it('counts the cards a yes creates and approves the version shown', async () => {
  render(<PlanTree plan={plan()} act={act} />);
  /* The one that repeats an existing card is updated, not created. */
  fireEvent.click(screen.getByRole('button', { name: 'Create 2, update 1' }));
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
  expect(screen.getByRole('button', { name: 'Create 2 cards' })).toBeTruthy();
});

it('holds the yes while a change asked for is being made, and says what was asked', () => {
  render(
    <PlanTree
      plan={plan({ waitsFor: { kind: 'turn' }, requests: [{ id: 'r1', text: 'Split it' }] })}
      act={act}
    />,
  );
  expect(screen.getByText('You asked: Split it')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Create 2, update 1' }).hasAttribute('disabled')).toBe(
    true,
  );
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

it('keeps what is typed, and the keyboard on it, when a redo moves the card to another milestone', () => {
  const view = render(<PlanTree plan={plan()} act={act} />);
  fireEvent.click(screen.getByRole('button', { name: /Start a return/, expanded: false }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  fireEvent.change(screen.getByLabelText('What it says'), { target: { value: 'Half a sentence' } });
  screen.getByLabelText('What it says').focus();
  const [first, ...rest] = tree().cards;
  const moved = tree({
    version: 2,
    milestones: [...tree().milestones, { id: 'm2', title: 'The shop follows' }],
    cards: [...rest, { ...first, milestone: 'm2', changed: 2 }],
  });
  view.rerender(<PlanTree plan={plan({}, moved)} act={act} />);
  const body = screen.getByLabelText('What it says') as HTMLTextAreaElement;
  expect(body.value).toBe('Half a sentence');
  expect(document.activeElement).toBe(body);
});

it('takes no look for granted from an edit that changed nothing', async () => {
  const unchanged = jest.fn(async (_id: string, action: string) =>
    action === 'seen' ? undefined : { ...plan({}, tree({ version: 2 })), edited: false },
  );
  const view = render(<PlanTree plan={plan()} act={unchanged} />);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Keep Refund it' }));
  await waitFor(() => expect(unchanged).toHaveBeenCalledWith(plan().id, 'edit', expect.anything()));
  view.rerender(<PlanTree plan={plan({}, tree({ version: 2 }))} act={unchanged} />);
  expect(screen.getByRole('button', { name: 'I have seen the changes' })).toBeTruthy();
});

it('holds the yes while something typed is not saved or sent', () => {
  render(<PlanTree plan={plan()} act={act} />);
  const create = () => screen.getByRole('button', { name: 'Create 2, update 1' });
  fireEvent.click(screen.getByRole('button', { name: /Start a return/, expanded: false }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  expect(create().hasAttribute('disabled')).toBe(false);
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Ask for a return' } });
  expect(create().hasAttribute('disabled')).toBe(true);
  expect(screen.getByText('Save or cancel your edit of Start a return first.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(create().hasAttribute('disabled')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Ask for a change' }));
  fireEvent.change(screen.getByLabelText('What should change?'), { target: { value: 'Split' } });
  expect(create().hasAttribute('disabled')).toBe(true);
});

it('names the card the tracker refused, lets it be corrected and goes on with the rest', () => {
  const [first, ...rest] = tree().cards;
  const refused = tree({
    decision: 'create',
    cards: [{ ...first, created: 'APP-2' }, ...rest],
    refused: { card: 'c2', reason: 'Estimate not on the scale.' },
  });
  const stopped = plan(
    { stage: 'filing', waitsFor: { kind: 'stopped', reason: 'filing' } },
    refused,
  );
  render(<PlanTree plan={stopped} act={act} />);
  expect(screen.getByRole('alert').textContent).toBe(
    'The tracker refused Refund it: Estimate not on the scale. Correct it or leave it out to go on.',
  );
  expect(screen.queryByText(/Creating the cards/)).toBeNull();
  expect(screen.queryByRole('checkbox', { name: 'Keep Start a return' })).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'Keep Refund it' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Ask for a change' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Create the cards left: 1' }));
  expect(act).toHaveBeenCalledWith(plan().id, 'retry', undefined);
});

it('shows the texts of the plan read by itself, and edits none before they are there', () => {
  const bare = tree({ cards: tree().cards.map(({ body: _body, ...card }) => card) });
  const view = render(<PlanTree plan={plan({}, bare)} act={act} />);
  fireEvent.click(screen.getByRole('button', { name: /Start a return/, expanded: false }));
  expect(screen.getByRole('button', { name: 'Edit' }).hasAttribute('disabled')).toBe(true);
  mockWhole = [plan()];
  view.rerender(<PlanTree plan={plan({}, bare)} act={act} />);
  expect(screen.getByText('From the order.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Edit' }).hasAttribute('disabled')).toBe(false);
});

it('says a change was not made, and offers to try again or to leave the plan as it is', async () => {
  const stopped = plan({
    waitsFor: { kind: 'stopped', reason: 'allowance' },
    requests: [{ id: 'r1', text: 'Split it' }],
  });
  const view = render(<PlanTree plan={stopped} act={act} />);
  expect(screen.getByText('The change was not made.')).toBeTruthy();
  expect(screen.queryByText('Your change is being made.')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(act).toHaveBeenCalledWith(plan().id, 'retry', undefined);
  const leave = screen.getByRole('button', { name: 'Leave it as it is' });
  await waitFor(() => expect(leave.hasAttribute('disabled')).toBe(false));
  fireEvent.click(leave);
  expect(act).toHaveBeenCalledWith(plan().id, 'keep', undefined);
  view.rerender(<PlanTree plan={plan()} act={act} />);
  const create = screen.getByRole('button', { name: 'Create 2, update 1' });
  await waitFor(() => expect(create.hasAttribute('disabled')).toBe(false));
});
