/* eslint-disable i18next/no-literal-string -- stand-ins for the parts this spec does not look at */
import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { ChangesFeed } from '../ChangesFeed';
import { changesOf } from '../changes';
import type { HistoryEntry } from '../model';

const mockUndo = jest.fn();
const mockDecide = jest.fn();

jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key} ${Object.values(values).join(' ')}` : key,
}));
jest.mock('@librechat/client', () => ({
  Button: ({ children, loading: _l, ...props }: any) => <button {...props}>{children}</button>,
}));
jest.mock('~/components/TenantSettings/ui', () => ({
  Callout: ({ children }: { children: React.ReactNode }) => <div role="alert">{children}</div>,
}));
jest.mock('~/components/TenantSettings/useTenantSettings', () => ({ problemText: () => '' }));
jest.mock('../api', () => ({
  useUndoCommit: () => ({ mutate: mockUndo, isLoading: false, isError: false }),
  useDecide: () => ({ mutate: mockDecide, isLoading: false, variables: undefined, error: null }),
}));
jest.mock('../ProposalCard', () => ({
  ProposalCard: ({ proposal, onDecide }: any) => (
    <div>
      proposal {proposal.id}
      <button type="button" onClick={() => onDecide('approve')}>
        apply
      </button>
    </div>
  ),
}));

const entry = (over: Partial<HistoryEntry>): HistoryEntry => ({
  commit: 'aaaaaaaa11111111',
  at: new Date(Date.now() - 3_600_000).toISOString(),
  subject: 'skill(people/abc/skills/revision-pr): update',
  actor: 'learner:abc/chat',
  machine: null,
  why: 'corrected twice in chat',
  op: 'edit',
  target: null,
  ...over,
});

const directory: any = {
  ready: true,
  voices: [],
  machines: [],
  machinesKnown: true,
  voiceName: (id: string) => id,
  machineName: (id: string) => id,
};

const state = (entries: HistoryEntry[], over: Record<string, unknown> = {}): any => {
  const changes = changesOf(entries);
  return {
    history: { isLoading: false, isError: false },
    proposals: { isLoading: false },
    changes,
    openProposals: [],
    seenAt: null,
    unseenChanges: changes.filter((c) => !c.undone).length,
    markSeen: jest.fn(),
    ...over,
  };
};

const feed = (s: any, canWrite = true) =>
  render(
    <ChangesFeed state={s} directory={directory} canWrite={canWrite} onOpenLearned={jest.fn()} />,
  );

describe('the Modifiche tab', () => {
  beforeEach(() => {
    mockUndo.mockReset();
    mockDecide.mockReset();
  });

  it('shows each change with the reason in the learner’s words, and undoes exactly that commit', () => {
    feed(state([entry({ commit: 'c1c1c1c1' })]));

    const item = screen.getByTestId('skill-change');
    expect(item).toHaveTextContent('revision-pr');
    expect(item).toHaveTextContent('com_skills_change_why corrected twice in chat');
    fireEvent.click(within(item).getByTestId('skill-change-undo'));
    expect(mockUndo).toHaveBeenCalledWith('c1c1c1c1');
  });

  it('offers Restore, not Undo, for a skill the learner deleted', () => {
    feed(state([entry({ subject: 'skill(people/abc/skills/old-one): delete', op: 'delete' })]));

    expect(screen.getByTestId('skill-change-undo')).toHaveTextContent('com_skills_change_restore');
  });

  it('says a change is undone and offers nothing more for it', () => {
    feed(
      state([
        entry({
          commit: 'ffff0000aaaa',
          subject: 'skill(people/abc): revert 1234abcd',
          actor: 'person:abc',
        }),
        entry({ commit: '1234abcd9999' }),
      ]),
    );

    expect(screen.getByTestId('skill-change')).toHaveTextContent('com_skills_change_undone');
    expect(screen.queryByTestId('skill-change-undo')).toBeNull();
  });

  it('offers no undo to a role that cannot write the library', () => {
    feed(state([entry({})]), false);

    expect(screen.queryByTestId('skill-change-undo')).toBeNull();
  });

  it('marks what the person has not seen, and Mark as seen clears it through the page’s state', () => {
    const markSeen = jest.fn();
    feed(state([entry({})], { markSeen }));

    expect(screen.getByTestId('skill-change')).toHaveAttribute('data-unseen', 'true');
    fireEvent.click(screen.getByTestId('skill-changes-seen'));
    expect(markSeen).toHaveBeenCalled();
  });

  it('hides Mark as seen when everything is seen, and the mark with it', () => {
    feed(state([entry({})], { seenAt: new Date().toISOString(), unseenChanges: 0 }));

    expect(screen.getByTestId('skill-change')).toHaveAttribute('data-unseen', 'false');
    expect(screen.queryByTestId('skill-changes-seen')).toBeNull();
  });

  it('filters by who made the change, and Proposals shows only the agents’ proposals, which Apply decides', () => {
    feed(
      state(
        [
          entry({ commit: 'l1l1l1l1', subject: 'skill(people/abc/skills/from-chat): update' }),
          entry({
            commit: 'a1a1a1a1',
            actor: 'agent:abc/devbox/omp',
            subject: 'skill(people/abc/skills/from-agent): update',
          }),
        ],
        { openProposals: [{ id: 'p1p1p1p1p1p1' }] },
      ),
    );
    expect(screen.getAllByTestId('skill-change')).toHaveLength(2);

    fireEvent.click(screen.getByLabelText('com_skills_changes_agent'));
    expect(screen.getAllByTestId('skill-change')).toHaveLength(1);
    expect(screen.getByTestId('skill-change')).toHaveTextContent('from-agent');
    expect(screen.queryByText(/proposal p1/)).toBeNull();

    fireEvent.click(screen.getByLabelText('com_skills_changes_proposals'));
    expect(screen.queryByTestId('skill-change')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'apply' }));
    expect(mockDecide).toHaveBeenCalledWith({ id: 'p1p1p1p1p1p1', decision: 'approve' });
  });

  it('says there is nothing to review in one sentence with one action', () => {
    const onOpenLearned = jest.fn();
    render(
      <ChangesFeed
        state={state([])}
        directory={directory}
        canWrite
        onOpenLearned={onOpenLearned}
      />,
    );

    expect(screen.getByText('com_skills_changes_empty')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'com_skills_changes_open_learned' }));
    expect(onOpenLearned).toHaveBeenCalled();
  });
});
