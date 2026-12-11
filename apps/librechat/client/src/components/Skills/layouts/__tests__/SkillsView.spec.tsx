import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router-dom';
import { Permissions } from 'librechat-data-provider';
import SkillsView from '../SkillsView';

const mockUseHasAccess = jest.fn((..._args: unknown[]) => true);
let mockRolesLoaded = true;
let mockPhone = false;

jest.mock('@librechat/client', () => ({
  useMediaQuery: () => mockPhone,
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}));

jest.mock('~/components/Loading', () => ({
  Loading: () => <div data-testid="loading" />,
}));

jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({
  __esModule: true,
  default: () => <div data-testid="open-sidebar" />,
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: (...args: unknown[]) => mockUseHasAccess(...args),
  useAuthContext: () => ({
    user: { role: 'admin' },
    roles: mockRolesLoaded ? { admin: {} } : {},
  }),
}));

jest.mock('~/components/Skills/forms', () => ({
  CreateSkillForm: () => <div data-testid="create-skill-form" />,
  SkillForm: ({ skillId }: { skillId: string }) => <div data-testid="skill-form">{skillId}</div>,
}));
jest.mock('../SkillsPage', () => ({
  __esModule: true,
  default: ({ skillId }: { skillId?: string }) => (
    <main data-testid="skills-page">{skillId ?? 'no skill open'}</main>
  ),
}));
jest.mock('~/components/Skills/library/RulesView', () => ({
  __esModule: true,
  default: () => <div data-testid="rules-view" />,
}));

const ROUTES = [
  { path: '/skills', element: <SkillsView /> },
  { path: '/skills/new', element: <SkillsView /> },
  { path: '/skills/rules', element: <SkillsView /> },
  { path: '/skills/:skillId', element: <SkillsView /> },
  { path: '/skills/:skillId/edit', element: <SkillsView /> },
  { path: '/c/new', element: <div data-testid="new-chat" /> },
];

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

function renderAt(path: string) {
  const router = createMemoryRouter(
    ROUTES.map((route) => ({
      ...route,
      element: (
        <>
          {route.element}
          <Where />
        </>
      ),
    })),
    { initialEntries: [path] },
  );
  return render(<RouterProvider router={router} />);
}

describe('SkillsView', () => {
  beforeEach(() => {
    mockUseHasAccess.mockReset();
    mockUseHasAccess.mockReturnValue(true);
    mockRolesLoaded = true;
    mockPhone = false;
  });

  it('waits for the roles before it decides anything', () => {
    mockRolesLoaded = false;
    renderAt('/skills');

    expect(screen.getByTestId('loading')).toBeInTheDocument();
    expect(screen.queryByTestId('skills-page')).not.toBeInTheDocument();
  });

  it('sends a person without the skills permission to a new chat', () => {
    mockUseHasAccess.mockReturnValue(false);
    renderAt('/skills');

    expect(screen.getByTestId('new-chat')).toBeInTheDocument();
  });

  it('opens the list with no skill open for /skills, and the skill of the address for /skills/:id', () => {
    const { unmount } = renderAt('/skills');
    expect(screen.getByTestId('skills-page')).toHaveTextContent('no skill open');
    unmount();

    renderAt('/skills/skill-id');
    expect(screen.getByTestId('skills-page')).toHaveTextContent('skill-id');
  });

  it('draws the create form for /skills/new, and sends a person who may not create back to the list', () => {
    const { unmount } = renderAt('/skills/new');
    expect(screen.getByTestId('create-skill-form')).toBeInTheDocument();
    unmount();

    mockUseHasAccess.mockImplementation(
      (args: unknown) => (args as { permission: string }).permission === Permissions.USE,
    );
    renderAt('/skills/new');
    expect(screen.getByTestId('skills-page')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/skills');
  });

  it('draws the editor for /skills/:id/edit, not the list', () => {
    renderAt('/skills/skill-id/edit');

    expect(screen.getByTestId('skill-form')).toHaveTextContent('skill-id');
    expect(screen.queryByTestId('skills-page')).not.toBeInTheDocument();
  });

  it('puts the always-on rules on the shared frame under their own title, with a way back to the list on a phone', () => {
    mockPhone = true;
    renderAt('/skills/rules');

    expect(
      screen.getByRole('heading', { level: 1, name: 'com_skills_rules_title' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('rules-view')).toBeInTheDocument();
    expect(screen.getAllByRole('main')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'com_skills_back' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/skills');
  });
});
