import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import { RecoilRoot } from 'recoil';

jest.mock('react-dnd', () => ({
  useDrop: () => [{ isDropOver: false, canDrop: false }, jest.fn()],
}));
jest.mock('@librechat/client', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
  TooltipAnchor: ({ render }: any) => render,
  DropdownPopup: () => null,
  NewChatIcon: () => null,
  buttonVariants: () => '',
}));
jest.mock('../dnd', () => ({
  CONVERSATION_DRAG_TYPE: 'conversation',
  markExternalHover: jest.fn(),
  useAssignDroppedConversation: () => jest.fn(),
  useEffectiveProjectId: () => null,
}));
jest.mock('~/data-provider/Teams', () => ({ useTeams: () => undefined }));
jest.mock('~/data-provider', () => ({
  useProjectsInfiniteQuery: () => ({ data: undefined, isLoading: true }),
  useActiveJobs: () => ({ data: undefined }),
  useConversationsInfiniteQuery: () => ({ data: undefined, isLoading: true }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useLocalStorage: (_key: string, initial: unknown) => [initial, jest.fn()],
  useNewConvo: () => ({ newConversation: jest.fn() }),
}));
jest.mock('~/components/Teams/TeamsNearby', () => () => null);

jest.mock('~/components/Projects/ProjectCreateDialog', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('~/components/Projects/ProjectDeleteDialog', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('~/components/Projects/ProjectEditDialog', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('~/components/ui', () => ({
  Collapse: ({ children }: any) => <div>{children}</div>,
}));
jest.mock('../Convo', () => ({ __esModule: true, default: () => null }));

import ProjectsSection from '../ProjectsSection';

describe('ProjectsSection while the projects load', () => {
  it('holds a still placeholder, no mark', () => {
    render(
      <MemoryRouter>
        <RecoilRoot>
          <ProjectsSection toggleNav={jest.fn()} isAuthenticated />
        </RecoilRoot>
      </MemoryRouter>,
    );
    expect(screen.getByTestId('projects-placeholder')).toBeInTheDocument();
    expect(document.querySelector('[role="status"][aria-busy="true"]')).toBeNull();
    expect(document.querySelector('.animate-spin')).toBeNull();
  });
});
