import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import ScheduleEmptyState from '../ScheduleEmptyState';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));

describe('ScheduleEmptyState', () => {
  it('says what to do and offers the one action that does it, for a role that can create', async () => {
    const onCreate = jest.fn();
    render(<ScheduleEmptyState onCreate={onCreate} />);

    expect(screen.getByText('com_ui_no_schedules_title')).toBeInTheDocument();
    expect(screen.getByText('com_ui_no_schedules')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_schedule_create_first' }));
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it('offers no action to a role that cannot create, since it would be a dead end', () => {
    render(<ScheduleEmptyState />);

    expect(screen.getByText('com_ui_no_schedules_title')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_no_schedules')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('swaps to the error message and retries on request', async () => {
    const onRetry = jest.fn();
    render(<ScheduleEmptyState isError onRetry={onRetry} />);

    expect(screen.getByText('com_ui_schedules_error')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_no_schedules_title')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
