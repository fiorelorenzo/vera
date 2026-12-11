import React from 'react';
import { RecoilRoot } from 'recoil';
import { ComposerActions } from '@librechat/chat/components';
import { render, screen, fireEvent, within } from '@testing-library/react';
import type { SteeringControls } from '@librechat/chat/react';
import type { ShortcutOverride } from '~/store/misc';
import { ComposerHostTestProvider } from 'test/composerHost';
import store from '~/store';

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useLocalize: () => (key: string) => key,
}));

/**
 * Renders the chevron menu eagerly. Ariakit's real show path depends on pointer
 * geometry and focus timers, which jsdom does not model — driving it from a test
 * asserts Ariakit's behavior rather than which rows this component offers.
 */
jest.mock('@ariakit/react', () => ({
  MenuProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  MenuButton: ({ children, ...rest }: React.ComponentProps<'button'>) => (
    <button type="button" data-testid="send-chevron" {...rest}>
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

/** A row of the chevron menu: the primary button repeats its own label, so rows are read inside the menu. */
const inMenu = (label: string) => within(screen.getByRole('menu')).getByText(label);

const TEXT = 'stop, do not run that command';

const mockInterruptSteer = jest.fn(() => true);
const mockSteerFromComposer = jest.fn(() => true);
const mockQueueFromComposer = jest.fn(() => true);
const mockInterruptAndSend = jest.fn(() => true);
const mockOnConsumed = jest.fn();

type StubOptions = {
  /** The primary action; defaults to steer while steering is possible, as the row tests below assume. */
  primary?: 'steer' | 'queue';
  pausedOnApproval?: boolean;
  canSteer?: boolean;
  canControlGeneration?: boolean;
};

const steeringStub = ({
  primary,
  pausedOnApproval = false,
  canSteer = true,
  canControlGeneration = true,
  steerInterruptsByDefault = false,
}: StubOptions & { steerInterruptsByDefault?: boolean }) => {
  const preferredAction = steerInterruptsByDefault ? 'interrupt' : 'steer';
  return {
    effectiveAction: primary ?? (canSteer ? preferredAction : 'queue'),
    canSteer,
    canControlGeneration,
    pausedOnApproval,
    duringRunActive: true,
    interruptSteer: mockInterruptSteer,
    steerFromComposer: mockSteerFromComposer,
    queueFromComposer: mockQueueFromComposer,
    interruptAndSend: mockInterruptAndSend,
  } as unknown as SteeringControls;
};

function Harness({
  steering,
  isNewConversation,
  enterToSend,
  disabled = false,
}: {
  steering: SteeringControls;
  isNewConversation: boolean;
  enterToSend: boolean;
  disabled?: boolean;
}) {
  return (
    <ComposerHostTestProvider>
      <ComposerActions
        text={TEXT}
        submitButtonRef={React.createRef<HTMLButtonElement>()}
        isSubmitting
        answersAsk={false}
        hasEndpoint
        steering={steering}
        isNewConversation={isNewConversation}
        getText={() => TEXT}
        onConsumed={mockOnConsumed}
        enterToSend={enterToSend}
        fileCount={0}
        sendDisabled={false}
        duringRunDisabled={disabled}
        showStopButton={false}
        setShowStopButton={jest.fn()}
        stop={jest.fn()}
        canStop
        isPreparingFromUrl={false}
      />
    </ComposerHostTestProvider>
  );
}

type MenuOptions = StubOptions & {
  enterInterrupts?: boolean;
  enterToSend?: boolean;
  shortcutsEnabled?: boolean;
  customShortcuts?: Record<string, ShortcutOverride>;
  isNewConversation?: boolean;
};

function openMenu(options: MenuOptions = {}) {
  const {
    enterInterrupts = false,
    enterToSend = true,
    shortcutsEnabled = true,
    customShortcuts = {},
    isNewConversation = false,
    ...stub
  } = options;
  render(
    <RecoilRoot
      initializeState={({ set }) => {
        set(store.shortcutsEnabled, shortcutsEnabled);
        set(store.customShortcuts, customShortcuts);
      }}
    >
      <Harness
        steering={steeringStub({ ...stub, steerInterruptsByDefault: enterInterrupts })}
        enterToSend={enterToSend}
        isNewConversation={isNewConversation}
      />
    </RecoilRoot>,
  );
  expect(inMenu('com_ui_interrupt_steer')).toBeInTheDocument();
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('DuringRunSendButton — external hold', () => {
  test('holds every open hovercard action and restores them when the hold lifts', () => {
    const controls = steeringStub({});
    const frame = (disabled: boolean) => (
      <RecoilRoot>
        <Harness steering={controls} isNewConversation={false} enterToSend disabled={disabled} />
      </RecoilRoot>
    );
    const view = render(frame(false));
    const labels = [
      'com_ui_add_to_response',
      'com_ui_send_after_response',
      'com_ui_interrupt_steer',
    ];
    view.rerender(frame(true));
    expect(screen.getByTestId('during-run-send-button')).toBeDisabled();
    for (const label of labels) {
      const row = inMenu(label).closest('button') as HTMLButtonElement;
      expect(row).toHaveAttribute('aria-disabled', 'true');
      expect(row.querySelector('kbd')).toBeNull();
      fireEvent.click(row);
    }
    expect(mockInterruptSteer).not.toHaveBeenCalled();
    expect(mockSteerFromComposer).not.toHaveBeenCalled();
    expect(mockQueueFromComposer).not.toHaveBeenCalled();
    expect(mockOnConsumed).not.toHaveBeenCalled();
    view.rerender(frame(false));
    const queue = inMenu('com_ui_send_after_response').closest('button') as HTMLButtonElement;
    expect(queue).toHaveAttribute('aria-disabled', 'false');
    fireEvent.click(queue);
    expect(mockQueueFromComposer).toHaveBeenCalledWith(TEXT);
    expect(mockOnConsumed).toHaveBeenCalledTimes(1);
  });
});

describe('DuringRunSendButton — Interrupt & steer availability', () => {
  /**
   * `useSteering.interruptSteer` hard-refuses while a run is paused for tool
   * approval, so a live row would silently do nothing at exactly the moment a
   * user is trying to stop a tool call.
   */
  test('disables Interrupt & steer while the run is paused on tool approval', () => {
    openMenu({ pausedOnApproval: true, canSteer: false });

    const row = inMenu('com_ui_interrupt_steer').closest('button');
    expect(row).toHaveAttribute('aria-disabled', 'true');

    fireEvent.click(row as HTMLButtonElement);
    expect(mockInterruptSteer).not.toHaveBeenCalled();
    expect(mockOnConsumed).not.toHaveBeenCalled();
  });

  test('keeps Interrupt disabled until the first conversation can be steered', () => {
    openMenu({ canSteer: false, isNewConversation: true });
    const row = inMenu('com_ui_interrupt_steer').closest('button');
    expect(row).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(row as HTMLButtonElement);
    expect(mockInterruptSteer).not.toHaveBeenCalled();
    expect(mockOnConsumed).not.toHaveBeenCalled();
  });

  test('the ordinary Steer row stays gated on canSteer', () => {
    openMenu({ pausedOnApproval: false, canSteer: false });

    const row = inMenu('com_ui_add_to_response').closest('button');
    expect(row).toHaveAttribute('aria-disabled', 'true');

    fireEvent.click(row as HTMLButtonElement);
    expect(mockSteerFromComposer).not.toHaveBeenCalled();
  });

  test('keeps Queue live but disables every generation mutation before the epoch arrives', () => {
    openMenu({ canSteer: false, canControlGeneration: false });

    expect(inMenu('com_ui_add_to_response').closest('button')).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(inMenu('com_ui_interrupt_steer').closest('button')).toHaveAttribute(
      'aria-disabled',
      'true',
    );

    const queue = inMenu('com_ui_send_after_response').closest('button') as HTMLButtonElement;
    expect(queue).toHaveAttribute('aria-disabled', 'false');
    fireEvent.click(queue);
    expect(mockQueueFromComposer).toHaveBeenCalledWith(TEXT);
    expect(mockOnConsumed).toHaveBeenCalled();
    expect(mockInterruptSteer).not.toHaveBeenCalled();
    expect(mockInterruptAndSend).not.toHaveBeenCalled();
  });

  test('both actions are available during a normal run', () => {
    openMenu({ pausedOnApproval: false, canSteer: true });

    expect(inMenu('com_ui_interrupt_steer').closest('button')).toHaveAttribute(
      'aria-disabled',
      'false',
    );
    expect(inMenu('com_ui_add_to_response').closest('button')).toHaveAttribute(
      'aria-disabled',
      'false',
    );
  });
});

/**
 * With `steerInterruptsByDefault` on, plain Enter routes through
 * `submitDuringRun` and PREEMPTS, while the ordinary Steer row deliberately
 * stays non-preempting when clicked. The ⏎ hint therefore cannot sit on the
 * Steer row — it would advertise a key that does something else.
 */
describe('DuringRunSendButton — Enter hint follows the interrupt preference', () => {
  const kbdFor = (label: string) =>
    inMenu(label).closest('button')?.querySelector('kbd')?.textContent ?? null;

  test('Enter is advertised on Steer when the preference is off', () => {
    openMenu({ canSteer: true, enterInterrupts: false });
    expect(kbdFor('com_ui_add_to_response')).toBe('⏎');
    expect(kbdFor('com_ui_interrupt_steer')).not.toBe('⏎');
  });

  test('Enter moves to Interrupt & steer when the preference is on', () => {
    openMenu({ canSteer: true, enterInterrupts: true });
    expect(kbdFor('com_ui_interrupt_steer')).toBe('⏎');
    /** No key reaches the plain Steer row in this mode, so it advertises none. */
    expect(kbdFor('com_ui_add_to_response')).toBeNull();
  });
});

/**
 * Hints come from the same decision table the composer executes
 * (`resolveComposerKeyDown`), so a chord that no longer triggers a row is
 * never advertised on it. Covers codex round 3: a chord rebound to an
 * editing-allowed global shortcut is yielded to the window-level handler,
 * and a submit rebound to Alt+Enter submits instead of interrupting.
 */
describe('DuringRunSendButton — hints follow the effective bindings', () => {
  const kbdFor = (label: string) =>
    inMenu(label).closest('button')?.querySelector('kbd')?.textContent ?? null;

  test('defaults advertise every chord', () => {
    openMenu({ canSteer: true });
    expect(kbdFor('com_ui_add_to_response')).toBe('⏎');
    expect(kbdFor('com_ui_send_after_response')).toBe('Ctrl ⏎');
    expect(kbdFor('com_ui_interrupt_steer')).toBe('Ctrl ⇧ ⏎');
    expect(screen.queryByText('com_ui_interrupt_send')).not.toBeInTheDocument();
  });

  test('drops a hint whose chord is rebound to a global shortcut', () => {
    openMenu({
      canSteer: true,
      customShortcuts: {
        focusSearch: { mac: 'Meta+Shift+Enter', other: 'Ctrl+Shift+Enter' },
      },
    });
    expect(kbdFor('com_ui_interrupt_steer')).toBe('Alt ⏎');
    expect(screen.queryByText('com_ui_interrupt_send')).not.toBeInTheDocument();
    expect(kbdFor('com_ui_send_after_response')).toBe('Ctrl ⏎');
  });

  test('drops the Interrupt & send hint when submit is rebound to its chord', () => {
    openMenu({
      canSteer: true,
      customShortcuts: {
        submitMessage: { mac: 'Alt+Enter', other: 'Alt+Enter' },
      },
    });
    expect(screen.queryByText('com_ui_interrupt_send')).not.toBeInTheDocument();
    expect(kbdFor('com_ui_add_to_response')).toBe('⏎');
    expect(kbdFor('com_ui_interrupt_steer')).toBe('Ctrl ⇧ ⏎');
  });

  test('a disabled row never advertises its chord', () => {
    openMenu({ pausedOnApproval: true, canSteer: false });
    /** Its action's own guard refuses the chord while paused on approval. */
    expect(kbdFor('com_ui_interrupt_steer')).toBeNull();
    /** The disabled Steer row drops its alternate-action hint the same way. */
    expect(kbdFor('com_ui_add_to_response')).toBeNull();
  });

  test('moves the default-action hint to Ctrl+Enter when Enter-to-send is off', () => {
    openMenu({ canSteer: true, enterToSend: false });
    /** Plain Enter inserts a newline during a run in this mode; ⌘/Ctrl+Enter submits the default. */
    expect(kbdFor('com_ui_add_to_response')).toBe('Ctrl ⏎');
    expect(kbdFor('com_ui_send_after_response')).toBeNull();
    expect(kbdFor('com_ui_interrupt_steer')).toBe('Ctrl ⇧ ⏎');
    expect(screen.queryByText('com_ui_interrupt_send')).not.toBeInTheDocument();
  });

  test('keeps plain Enter but hides shortcut hints when shortcuts are disabled', () => {
    openMenu({ canSteer: true, shortcutsEnabled: false });
    expect(kbdFor('com_ui_add_to_response')).toBe('⏎');
    expect(kbdFor('com_ui_send_after_response')).toBeNull();
    expect(kbdFor('com_ui_interrupt_steer')).toBeNull();
    expect(screen.queryByText('com_ui_interrupt_send')).not.toBeInTheDocument();
  });
});

/**
 * The queue is the primary action by default: the person's message waits for
 * the end of the answer, and adding it to the answer in progress is the
 * chevron's job.
 */
describe('DuringRunSendButton — send after this response is primary', () => {
  test('the primary button names the queue and the chevron offers adding to the answer', () => {
    openMenu({ primary: 'queue', canSteer: true });

    const primary = screen.getByTestId('during-run-send-button');
    expect(primary).toHaveAttribute('data-during-run-action', 'queue');
    expect(primary).toHaveAttribute('aria-label', 'com_ui_send_after_response');
    expect(inMenu('com_ui_add_to_response')).toBeInTheDocument();
    expect(inMenu('com_ui_add_to_response_info')).toBeInTheDocument();
  });

  test('adding to the answer from the chevron steers instead of queueing', () => {
    openMenu({ primary: 'queue', canSteer: true });

    fireEvent.click(inMenu('com_ui_add_to_response').closest('button') as HTMLButtonElement);

    expect(mockSteerFromComposer).toHaveBeenCalledWith(TEXT);
    expect(mockQueueFromComposer).not.toHaveBeenCalled();
    expect(mockOnConsumed).toHaveBeenCalled();
  });

  test('the queue row from the chevron queues, and the primary row is marked', () => {
    openMenu({ primary: 'queue', canSteer: true });

    const row = inMenu('com_ui_send_after_response').closest('button') as HTMLButtonElement;
    expect(row.querySelector('svg.lucide-check')).not.toBeNull();
    expect(
      (inMenu('com_ui_add_to_response').closest('button') as HTMLButtonElement).querySelector(
        'svg.lucide-check',
      ),
    ).toBeNull();
    fireEvent.click(row);
    expect(mockQueueFromComposer).toHaveBeenCalledWith(TEXT);
    expect(mockSteerFromComposer).not.toHaveBeenCalled();
  });

  test('a phone reads Accoda on the button while the full action stays its name', () => {
    openMenu({ primary: 'queue', canSteer: true });

    const primary = screen.getByTestId('during-run-send-button');
    expect(within(primary).getByText('com_ui_send_after_response_short')).toBeInTheDocument();
    expect(primary.querySelector('.md\\:hidden')?.textContent).toBe(
      'com_ui_send_after_response_short',
    );
  });
});

test('exposes exactly three modes in a stable order', () => {
  openMenu();
  const labels = ['com_ui_add_to_response', 'com_ui_send_after_response', 'com_ui_interrupt_steer'];
  const rows = screen.getAllByRole('menuitem');
  expect(rows).toHaveLength(labels.length);
  labels.forEach((label, index) => expect(rows[index]).toHaveTextContent(label));
});
