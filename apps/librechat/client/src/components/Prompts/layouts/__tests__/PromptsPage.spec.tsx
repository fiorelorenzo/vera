/* eslint-disable i18next/no-literal-string -- stand-ins for the parts this spec does not look at */
import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { RecoilRoot, useRecoilValue } from 'recoil';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, useLocation, useParams } from 'react-router-dom';
import { PermissionBits, SystemCategories } from 'librechat-data-provider';
import PromptsPage from '../PromptsPage';
import store from '~/store';

const group = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  _id: id,
  name,
  oneliner: `about ${name}`,
  category: 'general',
  command: id === 'g1' ? 'review' : undefined,
  author: 'u1',
  authorName: 'Me',
  updatedAt: '2026-11-20T10:00:00Z',
  productionPrompt: { prompt: 'text' },
  ...over,
});

let mockGroups = [group('g1', 'Review a PR'), group('g2', 'Draft a mail')];
let mockPermissions = new Set<number>([PermissionBits.EDIT, PermissionBits.DELETE]);
const mockDelete = jest.fn();

jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values?.name ? `${key}:${values.name}` : key,
  useDebounce: (value: string) => value,
  useAuthContext: () => ({ user: { id: 'u1' } }),
  useCategories: () => ({
    categories: [
      { value: 'general', label: 'General' },
      { value: 'code', label: 'Code' },
    ],
  }),
  useResourcePermissions: () => ({ hasPermission: (bit: number) => mockPermissions.has(bit) }),
}));
jest.mock('@librechat/client', () => ({
  Button: ({ children, loading: _l, ...props }: any) => <button {...props}>{children}</button>,
  Input: (props: any) => <input {...props} />,
  StatusBadge: ({ label }: { label: string }) => <span>{label}</span>,
  useMediaQuery: () => true,
  useToastContext: () => ({ showToast: jest.fn() }),
}));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);
jest.mock('~/components/Loading', () => ({ Loading: () => <div data-testid="loading" /> }));
jest.mock('~/Providers', () => ({
  usePromptGroupsContext: () => ({
    promptGroups: mockGroups,
    groupsQuery: { isLoading: false },
    nextCursor: null,
    fetchNextPage: jest.fn(),
    isFetchingNextPage: false,
    hasAccess: true,
  }),
}));
jest.mock('~/data-provider', () => ({
  useGetPromptGroup: (id: string) => ({
    isLoading: false,
    isError: false,
    data: mockGroups.find((one) => one._id === id),
  }),
  useDeletePromptGroup: () => ({ mutate: mockDelete, isLoading: false }),
}));
jest.mock('../../display/PromptDetails', () => ({ group }: any) => (
  <div>details of {group.name}</div>
));
jest.mock('../../buttons/CreatePromptButton', () => () => <button type="button">create</button>);
jest.mock('../../utils/CategoryIcon', () => () => null);
jest.mock('~/components/TenantSettings/RowMenu', () => ({
  RowMenu: ({ items, testId }: any) => (
    <div data-testid={testId}>
      {items.map((item: any) => (
        <button
          key={item.id}
          type="button"
          data-destructive={item.destructive}
          onClick={item.onSelect}
        >
          {item.label}
        </button>
      ))}
    </div>
  ),
}));
jest.mock('~/components/TenantSettings/ui', () => ({
  StepDialog: ({ title, children, footer }: any) => (
    <div role="dialog" aria-label={title}>
      {children}
      {footer}
    </div>
  ),
}));

function State() {
  const category = useRecoilValue(store.promptsCategory);
  const location = useLocation();
  return (
    <>
      <p data-testid="category">{category}</p>
      <p data-testid="where">{location.pathname}</p>
    </>
  );
}

function Page() {
  useParams();
  return <PromptsPage />;
}

function renderAt(path: string) {
  const element = (
    <RecoilRoot>
      <Page />
      <State />
    </RecoilRoot>
  );
  const router = createMemoryRouter(
    [
      { path: '/prompts', element },
      { path: '/prompts/:promptId', element },
    ],
    { initialEntries: [path] },
  );
  return render(<RouterProvider router={router} />);
}

describe('the Prompt page on the shared frame (LOR-1059)', () => {
  beforeEach(() => {
    mockGroups = [group('g1', 'Review a PR'), group('g2', 'Draft a mail')];
    mockPermissions = new Set([PermissionBits.EDIT, PermissionBits.DELETE]);
    mockDelete.mockReset();
  });

  it('has the page’s one title, three tabs and the categories as chips, over a grid of the prompts', () => {
    renderAt('/prompts');

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('com_ui_prompts');
    expect(
      within(screen.getByRole('tablist'))
        .getAllByRole('tab')
        .map((tab) => tab.textContent),
    ).toEqual(['com_prompts_tab_all', 'com_prompts_tab_mine', 'com_prompts_tab_shared']);
    expect(screen.getByLabelText('General')).toBeInTheDocument();
    expect(screen.getAllByTestId(/^prompt-row-/)).toHaveLength(2);
    expect(screen.getByTestId('prompt-row-g1')).toHaveTextContent('/review');
  });

  it('asks for my prompts or the shared ones from the tabs, and for a category from a chip', () => {
    renderAt('/prompts');

    fireEvent.click(screen.getByTestId('prompts-tab-mine'));
    expect(screen.getByTestId('category')).toHaveTextContent(SystemCategories.MY_PROMPTS);
    fireEvent.click(screen.getByTestId('prompts-tab-shared'));
    expect(screen.getByTestId('category')).toHaveTextContent(SystemCategories.SHARED_PROMPTS);
    fireEvent.click(screen.getByLabelText('Code'));
    expect(screen.getByTestId('category')).toHaveTextContent('code');
    expect(screen.getByTestId('prompts-tab-all')).toHaveAttribute('aria-selected', 'true');
  });

  it('opens a prompt in the side panel from its name, and closing returns to the list', () => {
    renderAt('/prompts');
    fireEvent.click(screen.getByTestId('prompt-open-g2'));

    expect(screen.getByTestId('where')).toHaveTextContent('/prompts/g2');
    expect(screen.getByTestId('detail-panel')).toHaveTextContent('details of Draft a mail');

    fireEvent.click(screen.getByTestId('detail-panel-close'));
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/prompts$/);
  });

  it('puts Delete in red in the row’s menu, asks first, and deletes only on the red button', () => {
    renderAt('/prompts');
    const menu = screen.getByTestId('prompt-menu-g1');
    const remove = within(menu).getByRole('button', { name: 'com_ui_delete' });
    expect(remove).toHaveAttribute('data-destructive', 'true');

    fireEvent.click(remove);
    expect(screen.getByRole('dialog')).toHaveAttribute(
      'aria-label',
      'com_prompts_delete_title:Review a PR',
    );
    expect(mockDelete).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('prompt-delete-confirm'));
    expect(mockDelete).toHaveBeenCalledWith({ id: 'g1' });
  });

  it('offers a person with no right to change a prompt neither Edit nor Delete', () => {
    mockPermissions = new Set();
    renderAt('/prompts');

    expect(within(screen.getByTestId('prompt-menu-g1')).queryByRole('button')).toBeNull();
  });

  it('says one sentence when nothing is listed', () => {
    mockGroups = [];
    renderAt('/prompts');

    expect(screen.getByText('com_ui_no_prompts_title')).toBeInTheDocument();
    expect(screen.queryByTestId('prompts-table')).toBeNull();
  });
});
