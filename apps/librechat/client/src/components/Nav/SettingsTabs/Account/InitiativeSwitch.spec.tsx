import { fireEvent, render, screen } from '@testing-library/react';
import InitiativeSwitch from './InitiativeSwitch';

const mockSet = jest.fn();
let mockData: { available: boolean; enabled: boolean } | undefined;

jest.mock('~/data-provider', () => ({
  useInitiativeQuery: () => ({ data: mockData }),
  useInitiativeMutation: () => ({ mutate: mockSet, isLoading: false }),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));

describe("the person's initiative switch", () => {
  beforeEach(() => mockSet.mockReset());

  it('shows their choice and sends the opposite when pressed', () => {
    mockData = { available: true, enabled: false };
    render(<InitiativeSwitch />);
    const toggle = screen.getByRole('switch', { name: 'com_ui_initiative' });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(mockSet).toHaveBeenCalledWith(true, expect.anything());
  });

  it('cannot be pressed before their choice is known', () => {
    mockData = undefined;
    render(<InitiativeSwitch />);
    expect(screen.getByRole('switch')).toBeDisabled();
  });
});
