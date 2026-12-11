import React, { forwardRef, useMemo, useRef } from 'react';
import { Zap, Clock, ZapOff } from 'lucide-react';
import { cn, SendActions, useLocalize } from '@librechat/client';
import type { ForwardRefExoticComponent, RefAttributes } from 'react';
import type { SendAction } from '@librechat/client';
import type { ComposerKeyContext, KeyChordSource } from '../../core/shortcuts';
import type { SteeringControls } from '../../react/steering/useSteering';
import { isMacPlatform, resolveComposerKeyDown } from '../../core/shortcuts';
import { useComposerHost } from '../../react/input';

/** The rows, the popover and the chord chips are shared with every other chat
 *  surface that can submit more than one way — see `SendActions`. */
type ActionRow = SendAction;

const PRIMARY = {
  steer: {
    label: 'com_ui_add_to_response',
    shortLabel: 'com_ui_add_to_response_short',
    PrimaryIcon: Zap,
  },
  interrupt: {
    label: 'com_ui_interrupt_steer',
    shortLabel: 'com_ui_interrupt_steer',
    PrimaryIcon: ZapOff,
  },
  queue: {
    label: 'com_ui_send_after_response',
    shortLabel: 'com_ui_send_after_response_short',
    PrimaryIcon: Clock,
  },
} as const;

type DuringRunSendButtonProps = {
  /** The composer's current text; the host owns the input state. */
  text: string;
  hasInlinePaste?: boolean;
  steering: SteeringControls;
  isNewConversation: boolean;
  getText: () => string;
  onConsumed: () => void;
  /** External hold (e.g. uploads in flight), mirroring the normal send button. */
  disabled?: boolean;
  /** Host-owned: whether Enter sends, so the rows advertise what the key handler does. */
  enterToSend: boolean;
};

/**
 * The send button while a run is generating: it takes over the send/stop slot
 * (and `submitButtonRef`, so Enter's synthetic click routes here) whenever the
 * composer holds text — submitting steers or queues per the effective action.
 * It is a split button: the primary action (by default, send after this
 * response) names itself, and the chevron lists every way to submit with its
 * shortcuts: queue, add to the answer in progress (⌘/Ctrl+Enter routes to the
 * non-default action) and interrupt & steer (⌘/Ctrl+Shift+Enter — requests an
 * earlier safe point; ⌥/Alt+Enter when that chord is free).
 * Clearing the composer restores the Stop button.
 */
const DuringRunSendButton: React.MemoExoticComponent<
  ForwardRefExoticComponent<DuringRunSendButtonProps & RefAttributes<HTMLButtonElement>>
> = React.memo(
  forwardRef((props: DuringRunSendButtonProps, ref: React.ForwardedRef<HTMLButtonElement>) => {
    const localize = useLocalize();
    const { useComposerBindings } = useComposerHost();
    const { shortcutsEnabled, submitOverride, yieldedChords } = useComposerBindings();
    const { steering, enterToSend } = props;
    const disabledRef = useRef(props.disabled);
    disabledRef.current = props.disabled;
    const content = props.text.trim();
    const primary = steering.effectiveAction;
    const modEnter = isMacPlatform ? '⌘⏎' : 'Ctrl ⏎';
    const altEnter = isMacPlatform ? '⌥⏎' : 'Alt ⏎';
    const modShiftEnter = isMacPlatform ? '⌘⇧⏎' : 'Ctrl ⇧ ⏎';

    /**
     * What each canonical chord actually does right now, asked of the same
     * decision table the composer executes. A hint only appears on a row its
     * chord still triggers: a chord rebound to a global shortcut (or claimed
     * by a rebound submit) is dropped rather than advertised on a row it no
     * longer reaches, and with Enter-to-send off, plain Enter inserts a
     * newline during a run, so ⌘/Ctrl+Enter carries the default action.
     */
    const verdicts = useMemo(() => {
      const ctx: ComposerKeyContext = {
        isComposing: false,
        isSubmitting: true,
        allowSubmitWhileGenerating: true,
        hasDuringRunModifier: true,
        shortcutsEnabled,
        enterToSend,
        submitOverride,
        yieldedChords,
      };
      const chord = (init: Partial<KeyChordSource>) =>
        resolveComposerKeyDown(
          { key: 'Enter', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...init },
          ctx,
        );
      const mod = isMacPlatform ? { metaKey: true } : { ctrlKey: true };
      return {
        plainEnter: chord({}),
        modEnter: chord(mod),
        modShiftEnter: chord({ ...mod, shiftKey: true }),
        altEnter: chord({ altKey: true }),
      };
    }, [enterToSend, shortcutsEnabled, submitOverride, yieldedChords]);

    /** The chord that submits the default action, if any still does. */
    let submitHint: string | undefined;
    if (verdicts.plainEnter === 'submit') {
      submitHint = '⏎';
    } else if (verdicts.modEnter === 'submit') {
      submitHint = modEnter;
    }
    const alternateHint = verdicts.modEnter === 'other' ? modEnter : undefined;
    let interruptSteerKbd: string | undefined;
    if (primary === 'interrupt' && submitHint != null) {
      interruptSteerKbd = submitHint;
    } else if (verdicts.modShiftEnter === 'preempt') {
      interruptSteerKbd = modShiftEnter;
    }

    const runAction = (action: (text: string) => boolean | void) => {
      if (disabledRef.current) {
        return;
      }
      const text = props.getText().trim();
      if (text.length === 0 && !props.hasInlinePaste) {
        return;
      }
      if (action(text) !== false) {
        props.onConsumed();
      }
    };

    let steerKbd: string | undefined = primary === 'queue' ? alternateHint : undefined;
    if (primary === 'steer') {
      steerKbd = submitHint;
    }

    const steerRow: ActionRow = {
      key: 'steer',
      label: localize('com_ui_add_to_response'),
      description: localize('com_ui_add_to_response_info'),
      selected: primary === 'steer',
      kbd: steerKbd,
      icon: <Zap className="text-status-warning h-4 w-4" aria-hidden="true" />,
      // A staged reasoning choice is a queued full turn, not a live steer.
      disabled: props.disabled || !steering.canSteer || steering.pendingReasoningOverride != null,
      onClick: () => runAction((text) => steering.steerFromComposer(text)),
    };
    const queueRow: ActionRow = {
      key: 'queue',
      label: localize('com_ui_send_after_response'),
      selected: primary === 'queue',
      kbd: primary === 'queue' ? submitHint : alternateHint,
      icon: <Clock className="text-status-info h-4 w-4" aria-hidden="true" />,
      disabled: props.disabled,
      onClick: () => runAction((text) => steering.queueFromComposer(text)),
    };
    /** Interrupt never becomes a stop-and-send fallback. */
    const interruptSteerRow: ActionRow = {
      key: 'interrupt-steer',
      label: localize('com_ui_interrupt_steer'),
      description: localize('com_ui_interrupt_steer_desc'),
      selected: primary === 'interrupt',
      kbd: interruptSteerKbd,
      icon: <ZapOff className="text-status-warning h-4 w-4" aria-hidden="true" />,
      disabled:
        props.disabled ||
        steering.pausedOnApproval ||
        !steering.canSteer ||
        steering.pendingReasoningOverride != null,
      onClick: () => runAction((text) => steering.interruptSteer(text)),
    };
    if (interruptSteerKbd == null && verdicts.altEnter === 'interrupt') {
      interruptSteerRow.kbd = altEnter;
    }
    const rows = primary === 'steer' ? [steerRow, queueRow] : [queueRow, steerRow];
    rows.push(interruptSteerRow);

    const { PrimaryIcon, ...primaryKeys } = PRIMARY[primary];
    const label = localize(primaryKeys.label);
    const shortLabel = localize(primaryKeys.shortLabel);

    return (
      <SendActions
        actions={rows}
        label={localize('com_ui_during_run_actions')}
        trigger="chevron"
        anchor={
          <button
            ref={ref}
            aria-label={label}
            id="during-run-send-button"
            disabled={(!content && !props.hasInlinePaste) || props.disabled === true}
            className={cn(
              'h-theme-control touch:h-theme-control-touch flex items-center justify-center gap-1.5 whitespace-nowrap',
              'rounded-l-theme-control-round bg-surface-submit text-text-on-status pr-3 pl-3.5 text-sm font-medium',
              'duration-motion-fast hover:bg-surface-submit-hover outline-offset-4 transition-colors',
              'ring-offset-surface-primary focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none',
              'disabled:bg-surface-tertiary disabled:text-text-secondary disabled:cursor-not-allowed',
            )}
            data-testid="during-run-send-button"
            data-during-run-action={primary}
            type="submit"
          >
            <PrimaryIcon className="size-4 shrink-0" aria-hidden="true" />
            <span className="hidden md:inline">{label}</span>
            <span className="md:hidden">{shortLabel}</span>
          </button>
        }
      />
    );
  }),
);

export default DuringRunSendButton;
