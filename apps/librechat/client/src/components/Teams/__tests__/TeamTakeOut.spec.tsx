/** TENANT-ONLY: a member takes a project out of one of their teams, after a yes. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ResourceType } from 'librechat-data-provider';
import TeamTakeOut from '../TeamTakeOut';
import '@testing-library/jest-dom';

const mockUpdate = jest.fn();
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('librechat-data-provider/react-query', () => ({
  useUpdateResourcePermissionsMutation: () => ({ mutateAsync: mockUpdate, isLoading: false }),
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));

it('writes nothing until the yes, then takes the team’s grant alone', async () => {
  mockUpdate.mockResolvedValue({});
  const onDone = jest.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TeamTakeOut
        resourceType={ResourceType.PROJECT}
        resourceId="p1"
        name="Site"
        team={{ id: 'rebase', name: 'Rebase' }}
        onClose={jest.fn()}
        onDone={onDone}
      />
    </QueryClientProvider>,
  );
  expect(mockUpdate).not.toHaveBeenCalled();

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'com_audience_team_take' }));
  });

  expect(mockUpdate).toHaveBeenCalledWith({
    resourceType: 'project',
    resourceId: 'p1',
    data: { updated: [], removed: [{ type: 'team', id: 'rebase' }] },
  });
  expect(onDone).toHaveBeenCalled();
});
