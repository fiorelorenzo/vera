import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { Check } from 'lucide-react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { ENTER, SAVE } from './ui';

/**
 * The frame every wizard of Settings shares (`docs/design/brief-connector-and-profile-wizards.md`): an in-area page, not a dialog, with a
 * numbered stepper at the left from 768px, "Step 2 of 3: Access" over the thin progress track on a phone, and a sticky foot (Cancel at
 * the left, Back, then Next, and on the last step the green button that does it). The step shown is the caller's to keep, in the
 * address, so a reload resumes. The repository wizard, the two connector wizards and the profile wizard share it.
 *
 * A wizard whose steps do not all end on the same button (the connector ones: "Add it" on the fourth of five, "Finish" on the last)
 * hands `primary` for the step it is on; without it the last step's button is `doLabel` and the others' is Next. With `heading`
 * the step opens on its own heading, which takes the focus when the step changes (not on the first draw).
 */

export type WizardStep = { id: string; label: string };

/** The foot's one forward button, when the step's is not the default Next / `doLabel`. */
export type Primary = {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  /** The green button: the step that does the thing, or the last one. */
  submit?: boolean;
};

export function Wizard({
  label,
  steps,
  index,
  children,
  canNext,
  busy,
  doLabel,
  heading,
  primary,
  canBack = true,
  cancelLabel,
  onBack,
  onNext,
  onDo,
  onCancel,
}: {
  /** The wizard's name for a screen reader. */
  label: string;
  steps: WizardStep[];
  index: number;
  children: ReactNode;
  canNext: boolean;
  busy?: boolean;
  /** The last step's button: what it does, in the person's words ("Add it"). */
  doLabel?: string;
  /** The step's own heading, drawn over its content and focused when the step changes. */
  heading?: string;
  primary?: Primary;
  /** False once going back would mean doing something again (after the change was applied). */
  canBack?: boolean;
  /** What the left button says once Cancel is no longer what it does ("Close": the change was applied and stays). */
  cancelLabel?: string;
  onBack: () => void;
  onNext?: () => void;
  onDo?: () => void;
  onCancel: () => void;
}) {
  const localize = useLocalize();
  const last = index === steps.length - 1;
  const current = steps[index];
  // The foot's one forward button: the step's own when it has one, else the last step's green button, else Next.
  const forward: Primary = primary
    ? { ...primary, disabled: primary.disabled || busy }
    : {
        label: last ? (doLabel ?? '') : localize('com_tenant_settings_next'),
        onClick: last ? (onDo ?? (() => undefined)) : (onNext ?? (() => undefined)),
        disabled: last ? !canNext || busy : !canNext,
        submit: last,
      };
  const title = useRef<HTMLHeadingElement>(null);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    title.current?.focus();
  }, [current?.id]);
  return (
    <section aria-label={label} className="flex min-h-[60dvh] flex-col">
      <div className="flex-1 md:grid md:grid-cols-[11rem_minmax(0,1fr)] md:gap-8">
        <ol className="hidden self-start md:sticky md:top-24 md:block" aria-label={label}>
          {steps.map((step, at) => {
            const done = at < index;
            const here = at === index;
            return (
              <li
                key={step.id}
                aria-current={here ? 'step' : undefined}
                className="flex min-h-11 items-center gap-3 text-sm"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-xs font-semibold motion-safe:transition-colors motion-safe:duration-200',
                    done && 'border-status-success bg-status-success text-text-on-status',
                    here && 'border-text-primary bg-text-primary text-surface-primary',
                    !done && !here && 'border-border-medium text-text-secondary',
                  )}
                >
                  {done ? <Check className="h-4 w-4" /> : at + 1}
                </span>
                <span className={cn(here ? 'font-medium' : 'text-text-secondary')}>
                  {step.label}
                  {done ? (
                    <span className="sr-only">
                      {' '}
                      ({localize('com_tenant_settings_repos_step_done')})
                    </span>
                  ) : null}
                </span>
              </li>
            );
          })}
        </ol>
        <div className="max-w-2xl min-w-0">
          <div className="mb-4 md:hidden">
            <p aria-live="polite" className="text-sm font-medium">
              {localize('com_tenant_settings_step', { step: index + 1, steps: steps.length })}
              {current ? `: ${current.label}` : ''}
            </p>
            <div className="mt-2 flex gap-1.5" aria-hidden="true">
              {steps.map((step, at) => (
                <span
                  key={step.id}
                  className={cn(
                    'bg-surface-tertiary h-1 flex-1 rounded-full motion-safe:transition-colors motion-safe:duration-200',
                    at <= index && 'bg-status-success',
                  )}
                />
              ))}
            </div>
          </div>
          <div key={current?.id} className={cn('flex flex-col gap-4', ENTER)}>
            {heading ? (
              <h3 ref={title} tabIndex={-1} className="text-base font-semibold outline-none">
                {heading}
              </h3>
            ) : null}
            {children}
          </div>
        </div>
      </div>
      <div className="border-border-light bg-presentation sticky bottom-0 z-10 mt-6 flex flex-wrap justify-end gap-2 border-t py-3">
        <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onCancel}>
          {cancelLabel ?? localize('com_ui_cancel')}
        </Button>
        {index > 0 && canBack ? (
          <Button type="button" variant="outline" className="min-h-11" onClick={onBack}>
            {localize('com_tenant_settings_back')}
          </Button>
        ) : null}
        <Button
          type="button"
          className={forward.submit ? SAVE : 'min-h-11'}
          disabled={forward.disabled}
          onClick={forward.onClick}
        >
          {forward.label}
        </Button>
      </div>
    </section>
  );
}
