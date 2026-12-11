/**
 * @jest-environment jsdom
 */
import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { SteeringControls } from '../../../react/steering/useSteering';
import type { ComposerBindings } from '../../../core/shortcuts';
import type { ComposerHost } from '../../../react/input';
import { emptyPaletteSources } from '../../../react/palette';
import { ComposerHostProvider } from '../../../react/input';
import { NO_HOST_BINDINGS } from '../../../core/shortcuts';
import DuringRunSendButton from '../DuringRunSendButton';

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useLocalize: () => (key: string) => key,
}));

/** Renders the chevron menu eagerly; jsdom reports zero pointer geometry to Ariakit's show path. */
jest.mock('@ariakit/react', () => ({
  MenuProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  MenuButton: ({ children, ...rest }: React.ComponentProps<'button'>) => (
    <button type="button" {...rest}>
      {children}
    </button>
  ),
  Menu: ({ children }: { children: React.ReactNode }) => <div role="menu">{children}</div>,
  MenuItem: ({
    children,
    onClick,
    disabled,
  }: {
    children: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" role="menuitem" aria-disabled={disabled === true} onClick={onClick}>
      {children}
    </button>
  ),
}));

const TEXT = 'stop, do not run that command';
const steerFromComposer = jest.fn(() => true);
const queueFromComposer = jest.fn(() => true);
const interruptSteer = jest.fn(() => true);
const onConsumed = jest.fn();

const steering = (overrides: Partial<SteeringControls> = {}): SteeringControls =>
  ({
    effectiveAction: 'steer',
    canSteer: true,
    canControlGeneration: true,
    pausedOnApproval: false,
    steerFromComposer,
    queueFromComposer,
    interruptSteer,
    ...overrides,
  }) as SteeringControls;

const hostWith = (bindings: ComposerBindings): ComposerHost => ({
  useComposerBindings: () => bindings,
  useShortcutDisplay: () => '',
  useShortcutAriaKey: () => undefined,
  usePaletteSources: emptyPaletteSources,
});

function renderButton({
  text = TEXT,
  hasInlinePaste = false,
  disabled = false,
  controls = steering(),
  bindings = NO_HOST_BINDINGS,
  enterToSend = true,
}: {
  text?: string;
  hasInlinePaste?: boolean;
  disabled?: boolean;
  controls?: SteeringControls;
  bindings?: ComposerBindings;
  enterToSend?: boolean;
} = {}) {
  return render(
    <ComposerHostProvider host={hostWith(bindings)}>
      <DuringRunSendButton
        text={text}
        hasInlinePaste={hasInlinePaste}
        steering={controls}
        isNewConversation={false}
        getText={() => text}
        onConsumed={onConsumed}
        enterToSend={enterToSend}
        disabled={disabled}
      />
    </ComposerHostProvider>,
  );
}

const row = (label: string) =>
  within(screen.getByRole('menu')).getByText(label).closest('button') as HTMLButtonElement;

beforeEach(() => {
  jest.clearAllMocks();
});

describe('DuringRunSendButton', () => {
  it('labels the submit slot with the effective action and disables it without text', () => {
    const { rerender } = renderButton();
    const button = screen.getByTestId('during-run-send-button');
    expect(button).toHaveAttribute('aria-label', 'com_ui_add_to_response');
    expect(button).toBeEnabled();

    rerender(
      <DuringRunSendButton
        text="   "
        steering={steering()}
        isNewConversation={false}
        getText={() => '   '}
        onConsumed={onConsumed}
        enterToSend
      />,
    );
    expect(screen.getByTestId('during-run-send-button')).toBeDisabled();
  });

  it('enables paste-only submission and forwards empty text to every explicit action', () => {
    renderButton({ text: '', hasInlinePaste: true });
    expect(screen.getByTestId('during-run-send-button')).toBeEnabled();
    for (const label of [
      'com_ui_send_after_response',
      'com_ui_add_to_response',
      'com_ui_interrupt_steer',
    ])
      fireEvent.click(row(label));
    expect(queueFromComposer).toHaveBeenCalledWith('');
    expect(steerFromComposer).toHaveBeenCalledWith('');
    expect(interruptSteer).toHaveBeenCalledWith('');
    expect(onConsumed).toHaveBeenCalledTimes(3);
  });

  it('runs the chosen row with the trimmed text and consumes the composer', () => {
    renderButton();

    fireEvent.click(row('com_ui_send_after_response'));
    expect(queueFromComposer).toHaveBeenCalledWith(TEXT);
    fireEvent.click(row('com_ui_add_to_response'));
    expect(steerFromComposer).toHaveBeenCalledWith(TEXT);
    expect(onConsumed).toHaveBeenCalledTimes(2);
  });

  it('holds every row while the host disables sending', () => {
    renderButton({ disabled: true });

    for (const label of [
      'com_ui_add_to_response',
      'com_ui_send_after_response',
      'com_ui_interrupt_steer',
    ]) {
      expect(row(label)).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(row(label));
    }
    expect(steerFromComposer).not.toHaveBeenCalled();
    expect(queueFromComposer).not.toHaveBeenCalled();
    expect(interruptSteer).not.toHaveBeenCalled();
    expect(onConsumed).not.toHaveBeenCalled();
  });

  it('moves the default row hint to the modifier chord when Enter does not send', () => {
    const { unmount } = renderButton();
    expect(row('com_ui_add_to_response')).toHaveTextContent('⏎');
    expect(row('com_ui_add_to_response')).not.toHaveTextContent('Ctrl');
    unmount();

    renderButton({ enterToSend: false });
    expect(row('com_ui_add_to_response')).toHaveTextContent('Ctrl ⏎');
  });
});
