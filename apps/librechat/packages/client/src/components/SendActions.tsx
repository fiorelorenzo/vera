import * as Ariakit from '@ariakit/react';
import { Check, ChevronDown } from 'lucide-react';
import type { ReactElement, ReactNode } from 'react';
import type { JSX } from 'react/jsx-runtime';
import { cn, disabledInkClasses } from '~/utils';

/** One alternate way to submit, offered from the send control rather than
 *  standing beside the field. */
export interface SendAction {
  key: string;
  label: string;
  /** The chord that still reaches this action, when one does. Omitted rather
   *  than guessed: advertising a key that has been rebound, yielded to a global
   *  shortcut, or disabled is worse than advertising none. */
  kbd?: string;
  icon?: ReactNode;
  /** A second line under the label, for a row whose effect needs a sentence. */
  description?: string;
  /** The row the primary button does: a chevron menu marks it with a check. */
  selected?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

const ROW_CLASS = cn(
  'flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm text-text-primary hover:bg-surface-tertiary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-border-xheavy aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
  disabledInkClasses,
);

const CHEVRON_CLASS =
  'flex shrink-0 items-center justify-center self-stretch rounded-r-theme-control-round border-l border-text-on-status/30 bg-surface-submit px-2 text-text-on-status transition-colors duration-motion-fast hover:bg-surface-submit-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-primary focus-visible:ring-offset-2 ring-offset-surface-primary touch:min-w-theme-control-touch';

function Kbd({ children }: { children: ReactNode }): JSX.Element {
  return (
    <kbd className="bg-surface-tertiary text-text-secondary ms-auto rounded-md px-1.5 py-0.5 font-sans text-xs">
      {children}
    </kbd>
  );
}

/**
 * The alternate submissions a send control offers on hover or focus.
 *
 * Every chat surface that can submit more than one way shows the same list in
 * the same place — hung off the send control, never lined up beside the field,
 * where a row would repeat what submitting already does. The anchor is passed
 * in whole so each host keeps its own button: its ref (Enter's synthetic click
 * routes through it), its submit type, and its own identifying attributes.
 *
 * With no actions the anchor renders alone, so a host can pass a list that is
 * sometimes empty without branching.
 */
export function SendActions({
  anchor,
  actions,
  label,
  trigger = 'hover',
}: {
  anchor: ReactElement;
  actions: SendAction[];
  label: string;
  /** `hover` hangs the list off the anchor on hover or focus; `chevron` draws a split button, the anchor
   *  with a chevron beside it that opens the list on a press, which a touch screen can do. */
  trigger?: 'hover' | 'chevron';
}): JSX.Element {
  if (actions.length === 0) return anchor;
  if (trigger === 'chevron') {
    return (
      <Ariakit.MenuProvider placement="top-end">
        <div className="flex items-stretch" data-testid="send-split">
          {anchor}
          <Ariakit.MenuButton aria-label={label} className={CHEVRON_CLASS}>
            <ChevronDown className="size-4" aria-hidden="true" />
          </Ariakit.MenuButton>
        </div>
        <Ariakit.Menu
          portal
          gutter={8}
          unmountOnHide
          aria-label={label}
          className="border-border-light bg-surface-secondary text-text-primary rounded-theme-menu-panel z-50 max-w-[min(22rem,calc(100vw-1.5rem))] min-w-[14rem] border p-1.5 shadow-lg outline-none"
        >
          {actions.map((action) => (
            <Ariakit.MenuItem
              key={action.key}
              className={ROW_CLASS}
              disabled={action.disabled === true}
              accessibleWhenDisabled
              onClick={action.disabled === true ? undefined : action.onClick}
            >
              {action.icon}
              <span className="flex min-w-0 flex-col text-left">
                <span>{action.label}</span>
                {action.description != null && (
                  <span className="text-text-secondary text-xs">{action.description}</span>
                )}
              </span>
              {action.selected === true && (
                <Check className="text-text-secondary ml-auto size-4 shrink-0" aria-hidden="true" />
              )}
              {action.kbd != null && action.disabled !== true && <Kbd>{action.kbd}</Kbd>}
            </Ariakit.MenuItem>
          ))}
        </Ariakit.Menu>
      </Ariakit.MenuProvider>
    );
  }
  return (
    <Ariakit.HovercardProvider placement="top-end" showTimeout={100} hideTimeout={150}>
      <Ariakit.HovercardAnchor render={anchor} />
      <Ariakit.Hovercard
        portal
        gutter={8}
        unmountOnHide
        aria-label={label}
        className="border-border-light bg-surface-secondary text-text-primary rounded-theme-menu-panel z-50 max-w-[90vw] min-w-[min(12rem,90vw)] border p-1.5 shadow-lg outline-hidden"
      >
        {actions.map((action) => (
          <button
            key={action.key}
            type="button"
            className={ROW_CLASS}
            aria-disabled={action.disabled === true}
            onClick={action.disabled === true ? undefined : action.onClick}
          >
            {action.icon}
            {action.label}
            {/* A disabled row's action refuses its chord too, so no hint. */}
            {action.kbd != null && action.disabled !== true && <Kbd>{action.kbd}</Kbd>}
          </button>
        ))}
      </Ariakit.Hovercard>
    </Ariakit.HovercardProvider>
  );
}

export default SendActions;
