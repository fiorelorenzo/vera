import { render, screen } from '@testing-library/react';
import type { TChatProject } from 'librechat-data-provider';
import ProjectDeleteDialog from '../ProjectDeleteDialog';
import en from '~/locales/en/translation.json';

let mockPages = false;
jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(),
  useLocation: () => ({ pathname: '/projects' }),
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { projectPagesEnabled: mockPages } }),
  useDeleteProjectMutation: () => ({ mutate: jest.fn(), isLoading: false }),
}));
jest.mock('@librechat/client', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    Button: Pass,
    OGDialog: Pass,
    OGDialogClose: Pass,
    OGDialogTitle: Pass,
    OGDialogHeader: Pass,
    OGDialogContent: Pass,
    useToastContext: () => ({ showToast: jest.fn() }),
  };
});
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

const project = { _id: 'a'.repeat(24), name: 'Rollout' } as TChatProject;
const dialog = () => <ProjectDeleteDialog open onOpenChange={jest.fn()} project={project} />;

it('says the pages go too, only where the installation keeps pages', () => {
  const { unmount } = render(dialog());
  expect(screen.queryByText(/com_ui_delete_project_pages/)).toBeNull();
  unmount();
  mockPages = true;
  render(dialog());
  expect(screen.getByText(/com_ui_delete_project_pages/)).toBeInTheDocument();
  expect(en.com_ui_delete_project_pages).toContain('pages');
});
