/* eslint-disable i18next/no-literal-string -- stand-ins for the parts this spec does not look at */
import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router-dom';
import SkillsPage from '../SkillsPage';

type Row = {
  skill: { _id: string; name: string; description: string; updatedAt: string };
  origin: { key: string };
  reach: { voices: string[] | 'all'; agents: boolean; machines: string[] | null };
  entry: { updatedAt: string } | undefined;
};

const row = (
  name: string,
  origin: string,
  reach: Row['reach'] = { voices: 'all', agents: false, machines: null },
): Row => ({
  skill: {
    _id: `id-${name}`,
    name,
    description: `about ${name}`,
    updatedAt: '2026-11-01T10:00:00Z',
  },
  origin: { key: origin },
  reach,
  entry: undefined,
});

let mockRows: Row[] = [];
let mockUnseen = 0;
let mockUsage: Map<string, number> | undefined;
let mockUnreachable = false;

jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { firstAgentName: 'Vera' } }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) =>
    values?.days !== undefined ? `${key}:${values.days}` : key,
  useDebounce: (value: string) => value,
  useHasAccess: () => true,
  useSkillActiveState: () => ({ isActive: () => true }),
}));
jest.mock('@librechat/client', () => ({
  Button: ({ children, loading: _l, ...props }: any) => <button {...props}>{children}</button>,
  Input: (props: any) => <input {...props} />,
  StatusBadge: ({ label }: { label: string }) => <span>{label}</span>,
  useMediaQuery: () => true,
}));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);
jest.mock('~/components/Loading', () => ({ Loading: () => <div data-testid="loading" /> }));
jest.mock('~/components/Skills/dialogs', () => ({ CreateSkillDialog: () => null }));
jest.mock('~/components/Skills/buttons', () => ({
  CreateSkillMenu: () => <button type="button">create</button>,
}));
jest.mock('~/components/Skills/dialogs/DeleteSkill', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('~/components/TenantSettings/RowMenu', () => ({ RowMenu: () => null }));
jest.mock('~/components/TenantSettings/Choices', () => ({}));
jest.mock('../../library/SkillPanel', () => ({
  SkillPanel: ({ skillId }: { skillId: string }) => <div data-testid="skill-panel">{skillId}</div>,
}));
jest.mock('../../library/ChangesFeed', () => ({
  ChangesFeed: () => <div data-testid="skill-changes">feed</div>,
}));
jest.mock('../../library/useSkillRows', () => ({
  useSkillRows: () => ({
    rows: mockRows,
    showRules: true,
    library: { isSuccess: true, isFetching: false, data: { canWrite: true }, refetch: jest.fn() },
    unreachable: mockUnreachable,
    isLoading: false,
    isReading: false,
  }),
}));
jest.mock('../../library/useChanges', () => ({
  useChanges: () => ({ unseen: mockUnseen, openProposals: [], changes: [] }),
}));
jest.mock('../../library/api', () => ({
  useSkillUsage: () => ({ data: mockUsage }),
  USAGE_DAYS: 30,
}));
jest.mock('../../library/directory', () => ({
  useDirectory: () => ({
    ready: true,
    voices: [{ id: 'chat', label: 'Chat' }],
    machines: [
      { id: 'devbox', name: 'Devbox' },
      { id: 'attic', name: 'Attic' },
    ],
    machinesKnown: true,
    voiceName: (id: string) => id,
    machineName: (id: string) => id,
  }),
}));

function Where() {
  const location = useLocation();
  return <p data-testid="where">{`${location.pathname}${location.search}`}</p>;
}

function renderAt(path: string) {
  const element = (
    <>
      <SkillsPage skillId={undefined} />
      <Where />
    </>
  );
  const router = createMemoryRouter(
    [
      { path: '/skills', element },
      {
        path: '/skills/:skillId',
        element: (
          <>
            <SkillsPageWithId />
            <Where />
          </>
        ),
      },
    ],
    { initialEntries: [path] },
  );
  return render(<RouterProvider router={router} />);
}

function SkillsPageWithId() {
  const id = useLocation().pathname.split('/')[2];
  return <SkillsPage skillId={id} />;
}

const ROWS = [
  row('mine-a', 'authored'),
  row('mine-b', 'authored', { voices: [], agents: true, machines: null }),
  row('mine-c', 'agent', { voices: [], agents: true, machines: ['devbox'] }),
  row('learned-a', 'learned', { voices: ['chat'], agents: false, machines: null }),
  row('team-a', 'team'),
  row('product-a', 'product'),
  row('product-b', 'product'),
];

describe('the Skill page on the shared frame', () => {
  beforeEach(() => {
    mockRows = ROWS;
    mockUnseen = 3;
    mockUsage = new Map([['mine-a', 18]]);
    mockUnreachable = false;
  });

  it('has the page’s one title and five origin tabs, then Modifiche with what is not seen', () => {
    renderAt('/skills');

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('com_ui_skills');
    const tabs = within(screen.getByRole('tablist')).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'com_skills_tab_mine3',
      'com_skills_tab_learned1',
      'com_skills_tab_team1',
      'com_skills_tab_product2',
      'com_skills_tab_vendored0',
      'com_skills_tab_changes3',
    ]);
  });

  it('lists yours (what you and your agents wrote) first, and a tab shows only its own origin, kept in the address', () => {
    renderAt('/skills');
    expect(screen.getAllByTestId(/^skill-row-/).map((r) => r.getAttribute('data-testid'))).toEqual([
      'skill-row-id-mine-a',
      'skill-row-id-mine-b',
      'skill-row-id-mine-c',
    ]);

    fireEvent.click(screen.getByTestId('skills-tab-product'));
    expect(screen.getAllByTestId(/^skill-row-/)).toHaveLength(2);
    expect(screen.getByTestId('where')).toHaveTextContent('/skills?tab=product');
  });

  it('opens on the tab the address names', () => {
    renderAt('/skills?tab=team');

    expect(screen.getAllByTestId(/^skill-row-/)).toHaveLength(1);
    expect(screen.getByTestId('skill-open-id-team-a')).toBeInTheDocument();
  });

  it('narrows a tab by where its skills arrive, from the select', () => {
    renderAt('/skills');
    const choose = (option: string) =>
      fireEvent.change(screen.getByLabelText('com_skills_filter_dest_label'), {
        target: { value: screen.getByRole<HTMLOptionElement>('option', { name: option }).value },
      });

    choose('com_skills_filter_dest_agents');
    expect(screen.getAllByTestId(/^skill-row-/)).toHaveLength(2);

    choose('Devbox');
    expect(screen.getAllByTestId(/^skill-row-/)).toHaveLength(2);
    choose('com_skills_filter_dest_voices');
    expect(screen.getAllByTestId(/^skill-row-/)).toHaveLength(1);
  });

  it('says how many conversations used each skill, a dash where use could not be read, never a made-up zero', () => {
    renderAt('/skills');
    expect(screen.getByTestId('skill-used-id-mine-a')).toHaveTextContent('18');
    expect(screen.getByTestId('skill-used-id-mine-b')).toHaveTextContent('0');

    mockUsage = undefined;
    const { unmount } = renderAt('/skills');
    unmount();
    renderAt('/skills');
    expect(screen.getAllByTestId('skill-used-id-mine-a').at(-1)).toHaveTextContent('\u2013');
  });

  it('shows the feed, not the table, on Modifiche', () => {
    renderAt('/skills?tab=changes');

    expect(screen.getByTestId('skill-changes')).toBeInTheDocument();
    expect(screen.queryByTestId('skills-table')).toBeNull();
  });

  it('opens a skill in the side panel from its name, and closing returns to the same tab', () => {
    renderAt('/skills?tab=learned');
    fireEvent.click(screen.getByTestId('skill-open-id-learned-a'));

    expect(screen.getByTestId('where')).toHaveTextContent('/skills/id-learned-a?tab=learned');
    expect(screen.getByTestId('skill-panel')).toHaveTextContent('id-learned-a');

    fireEvent.click(screen.getByTestId('detail-panel-close'));
    expect(screen.getByTestId('where')).toHaveTextContent('/skills?tab=learned');
  });

  it('says one sentence in an empty tab, with one action only on yours', () => {
    renderAt('/skills?tab=vendored');
    expect(screen.getByText('com_skills_empty_tab')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_skill_write_instructions' })).toBeNull();

    mockRows = [];
    const { unmount } = renderAt('/skills');
    unmount();
    renderAt('/skills');
    expect(
      screen.getAllByRole('button', { name: 'com_ui_skill_write_instructions' }).length,
    ).toBeGreaterThan(0);
  });

  it('has no tabs and no filters when the skills service did not answer: one notice, and every skill listed', () => {
    mockUnreachable = true;
    renderAt('/skills');

    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getAllByTestId(/^skill-row-/)).toHaveLength(ROWS.length);
  });
});
