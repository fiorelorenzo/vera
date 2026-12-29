/**
 * TENANT-ONLY: the team links of the sidebar, pressed with the column's own close. That close takes what to do once the drawer has
 * slid, so a link that hands it the click's event breaks on a desktop, where it runs what it is given at once.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ProjectGroupHeading } from '~/components/Projects/useProjectGroups';
import TeamsNearby from '../TeamsNearby';
import '@testing-library/jest-dom';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/data-provider/Teams', () => ({
  useTeams: () => ({ teams: [{ id: 'rebase', name: 'Rebase' }], mayMake: false }),
}));
jest.mock('../CreateTeamDialog', () => ({ __esModule: true, default: () => null }));

/** `toggleNav` of `ConversationsSection` on a wide screen. */
const toggleNav = jest.fn((afterSlide?: () => void) => {
  afterSlide?.();
});

it('opens a team’s page from the list and from a group’s heading', () => {
  const failed = jest.fn();
  window.addEventListener('error', failed);
  render(
    <MemoryRouter>
      <Routes>
        <Route
          path="/"
          element={
            <>
              <TeamsNearby onNavigate={toggleNav} />
              <ProjectGroupHeading
                group={{ key: 'rebase', teamId: 'rebase', label: 'Heading', projects: [] }}
                onNavigate={toggleNav}
              />
            </>
          }
        />
        <Route path="/teams/:teamId" element={<p data-testid="team-page" />} />
      </Routes>
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('link', { name: /Heading/ }));
  expect(screen.getByTestId('team-page')).toBeInTheDocument();
  expect(toggleNav).toHaveBeenLastCalledWith();
  expect(failed).not.toHaveBeenCalled();
  window.removeEventListener('error', failed);
});

it('closes the column from a team of the list without handing it the event', () => {
  render(<TeamsNearby onNavigate={toggleNav} />, { wrapper: MemoryRouter });
  fireEvent.click(screen.getByRole('link', { name: /Rebase/ }));
  expect(toggleNav).toHaveBeenLastCalledWith();
});
