import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TSchedule } from 'librechat-data-provider';
import ScheduleRow from '../ScheduleRow';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useClockFormat: () => true,
  useWeekStart: () => 0,
}));
jest.mock('~/data-provider', () => ({ useGetStartupConfig: () => ({ data: undefined }) }));
jest.mock('~/Providers', () => ({ useAgentsMapContext: () => ({ root: { name: 'Root' } }) }));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
  Trans: () => null,
}));
jest.mock('../useScheduleActions', () => ({
  __esModule: true,
  default: () => ({
    canWrite: false,
    mcpOutcomes: [],
    setEnabled: jest.fn(),
    toggling: false,
    runNow: jest.fn(),
    running: false,
    confirmDelete: jest.fn(),
    deleting: false,
  }),
}));
jest.mock('../Consent', () => ({
  __esModule: true,
  default: ({ canConfirm }: { canConfirm: boolean }) => (
    <div data-testid="consent-inspection">{String(canConfirm)}</div>
  ),
}));

const schedule: TSchedule = {
  id: 'schedule',
  user: 'owner',
  name: 'Digest',
  prompt: 'Read',
  agent_id: 'root',
  cadence: { frequency: 'daily', hour: 8, minute: 0 },
  timezone: 'UTC',
  target: 'new',
  enabled: false,
  runCount: 0,
  failureCount: 0,
  createdAt: '',
  updatedAt: '',
};

it.each([false, true])('keeps inspection after CREATE removal, feature disabled=%s', (disabled) => {
  render(
    <MemoryRouter>
      <ScheduleRow
        schedule={{ ...schedule, hasMCPConsent: disabled }}
        consentEnabled={!disabled}
        onEdit={jest.fn()}
        onOpenRuns={jest.fn()}
      />
    </MemoryRouter>,
  );
  fireEvent.keyDown(screen.getByTestId('schedule-menu-schedule'), { key: 'Enter' });
  fireEvent.click(screen.getByRole('menuitem', { name: 'com_ui_schedule_consent_title' }));
  expect(screen.getByTestId('consent-inspection')).toHaveTextContent('false');
  expect(screen.queryByRole('menuitem', { name: 'com_ui_schedule_run_now' })).toBeNull();
  expect(screen.queryByRole('switch')).toBeNull();
});
