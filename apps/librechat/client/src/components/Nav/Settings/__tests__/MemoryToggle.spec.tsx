import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import MemoryToggle from '../MemoryToggle';

const mockMutate = jest.fn();
const mockShowToast = jest.fn();
let mockFail = false;

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/data-provider', () => ({
  useGetUserQuery: () => ({ data: { personalization: { memories: true } } }),
  useUpdateMemoryPreferencesMutation: (options: {
    onSuccess?: () => void;
    onError?: () => void;
  }) => ({
    mutate: (...args: unknown[]) => {
      mockMutate(...args);
      if (mockFail) options.onError?.();
      else options.onSuccess?.();
    },
    isLoading: false,
  }),
}));

describe('MemoryToggle', () => {
  beforeEach(() => {
    mockMutate.mockClear();
    mockShowToast.mockClear();
    mockFail = false;
  });

  it('saves at once and says it was saved', async () => {
    render(<MemoryToggle />);
    await userEvent.click(screen.getByRole('switch'));
    expect(mockMutate).toHaveBeenCalledWith({ memories: false });
    expect(mockShowToast).toHaveBeenCalledWith({
      message: 'com_settings_saved',
      status: 'success',
    });
  });

  it('says it failed, and puts the switch back, when the server refuses', async () => {
    mockFail = true;
    render(<MemoryToggle />);
    await userEvent.click(screen.getByRole('switch'));
    expect(mockShowToast).toHaveBeenCalledWith({
      message: 'com_ui_error_updating_preferences',
      status: 'error',
    });
    expect(mockShowToast).not.toHaveBeenCalledWith({
      message: 'com_settings_saved',
      status: 'success',
    });
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  });
});
