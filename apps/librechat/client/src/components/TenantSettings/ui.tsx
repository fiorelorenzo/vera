import { useContext, useEffect, useId, useState } from 'react';
import type { ReactNode } from 'react';
import { Check, ChevronDown, CircleAlert, CircleCheck, CircleX, Copy, Info } from 'lucide-react';
import {
  Button,
  Input,
  OGDialog,
  OGDialogContent,
  OGDialogDescription,
  OGDialogTitle,
} from '@librechat/client';
import { Loading } from '~/components/Loading';
import { GuideAreaContext } from '~/components/Guide/context';
import GuideHelp from '~/components/Guide/GuideHelp';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/**
 * The few shapes every settings area is made of: a drawn card, a titled block, a callout, a pick-from-a-set list, an
 * "Advanced" disclosure, a step-by-step dialog and the skeleton an area shows while it loads. Colours and radii are the
 * fork's own tokens; every motion is behind `motion-safe`, so `prefers-reduced-motion` gets none of it.
 */

export const card = 'divide-y divide-border-light rounded-lg border border-border-light px-4';

/** An area, a step or a list row coming in: about 200 ms, nothing under reduced motion. */
export const ENTER =
  'motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-1 motion-safe:duration-200';

export const SAVE = 'min-h-11 bg-surface-submit text-text-on-status hover:bg-surface-submit-hover';
export const DANGER = 'min-h-11 border-status-error text-status-error';

const TONES = {
  info: 'border-status-info-border bg-status-info-subtle',
  warn: 'border-status-warning-border bg-status-warning-subtle',
  error: 'border-status-error-border bg-status-error-subtle',
  ok: 'border-status-success-border bg-status-success-subtle',
} as const;

const TONE_ICON = { info: Info, warn: CircleAlert, error: CircleX, ok: CircleCheck } as const;
const TONE_TEXT = {
  info: 'text-status-info',
  warn: 'text-status-warning',
  error: 'text-status-error',
  ok: 'text-status-success',
} as const;

/**
 * A sentence the person has to read: what will happen, what went wrong, what was done. `icon` draws the tone's glyph before it, so a
 * result is colour, icon and words (the wizards' results and failures); the glyph is decoration, the words say the state.
 */
export function Callout({
  tone = 'info',
  children,
  role,
  className,
  icon = false,
}: {
  tone?: keyof typeof TONES;
  children: ReactNode;
  role?: 'alert' | 'status';
  /** Classes of the content when `icon` is drawn (the callout's own are then the row of glyph and content). */
  className?: string;
  icon?: boolean;
}) {
  const Icon = TONE_ICON[tone];
  return (
    <div
      role={role ?? (tone === 'error' ? 'alert' : undefined)}
      className={cn(
        'text-text-primary rounded-lg border px-3 py-2 text-sm',
        TONES[tone],
        icon && 'flex items-start gap-2',
        ENTER,
        icon ? undefined : className,
      )}
    >
      {icon ? (
        <>
          <Icon aria-hidden="true" className={cn('mt-0.5 h-4 w-4 shrink-0', TONE_TEXT[tone])} />
          <div className={cn('min-w-0 flex-1', className)}>{children}</div>
        </>
      ) : (
        children
      )}
    </div>
  );
}

/** An area's one-sentence purpose and, when it has one, its main action. */
export function AreaIntro({
  title,
  text,
  action,
  titleInHeader = false,
}: {
  title: string;
  /** A section whose tabs come right under its title says its words under the tabs: it then draws the title alone. */
  text?: string;
  action?: ReactNode;
  /** The page's header already says this title at every width (a page that is one area, such as Connections): it is never drawn twice. */
  titleInHeader?: boolean;
}) {
  const place = useContext(GuideAreaContext);
  return (
    <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
      {/* A basis of 16rem, not 0: below that the actions wrap under the text instead of squeezing it to one word a line. */}
      <div className="min-w-0 flex-[1_1_16rem]">
        {/* On a phone the page header already carries this title: it is not drawn twice, but it stays in the outline so the blocks below are h3 under an h2. */}
        <div className="flex items-center gap-1">
          <h2
            className={cn(
              'sr-only text-lg font-semibold tracking-tight',
              !titleInHeader && 'md:not-sr-only',
            )}
          >
            {title}
          </h2>
          {/* On a phone the page's header carries it, beside the title. */}
          {place ? <GuideHelp place={place} className="-my-2 hidden md:inline-flex" /> : null}
        </div>
        {text ? <p className="text-text-secondary mt-0.5 text-sm">{text}</p> : null}
      </div>
      {action}
    </div>
  );
}

/** A titled group of settings with its own one-line explanation. */
export function Block({
  title,
  help,
  children,
  action,
}: {
  title: string;
  help?: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section aria-label={title} className="mt-8 first:mt-0">
      <div className="mb-2 flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-base font-semibold">{title}</h3>
          {help ? <p className="text-text-secondary mt-0.5 text-sm">{help}</p> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

export type PickOption = {
  value: string;
  label: string;
  hint?: string;
  lead?: ReactNode;
  /** Held already by another tick (shown ticked, not editable): its own state is not the stored one. */
  locked?: boolean;
};

/**
 * Pick from a known set: the voices, the connectors, the capabilities, the people. A checkbox per option under a legend, so a
 * value is never typed, never misspelt and never one the service has to refuse as unknown.
 */
export function Checklist({
  legend,
  help,
  options,
  value,
  onChange,
  disabled,
  empty,
}: {
  legend: string;
  help?: string;
  options: PickOption[];
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  empty?: string;
}) {
  const legendId = useId();
  const known = new Set(options.map((o) => o.value));
  // A value the set does not know (a connector since removed) stays visible and removable instead of vanishing.
  const all: PickOption[] = [
    ...options,
    ...value.filter((v) => !known.has(v)).map((v) => ({ value: v, label: v })),
  ];
  return (
    <div role="group" aria-labelledby={legendId} className="py-3">
      <p id={legendId} className="text-text-primary text-sm font-medium">
        {legend}
      </p>
      {help ? <p className="text-text-secondary mt-0.5 text-xs">{help}</p> : null}
      {all.length === 0 ? (
        <p className="text-text-secondary mt-2 text-sm">{empty}</p>
      ) : (
        <ul className="mt-2 grid gap-x-4 sm:grid-cols-2">
          {all.map((option) => {
            const locked = option.locked === true;
            const on = locked || value.includes(option.value);
            return (
              <li key={option.value}>
                <label className="flex min-h-11 cursor-pointer items-start gap-2.5 py-2 text-sm">
                  <input
                    type="checkbox"
                    className="mt-0.5 h-5 w-5 shrink-0"
                    checked={on}
                    disabled={disabled || locked}
                    onChange={() =>
                      onChange(
                        on ? value.filter((v) => v !== option.value) : [...value, option.value],
                      )
                    }
                  />
                  {option.lead}
                  <span className="min-w-0">
                    <span className="break-words">{option.label}</span>
                    {option.hint ? (
                      <span className="text-text-secondary block text-xs">{option.hint}</span>
                    ) : null}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/**
 * The words of the service behind a failure (its exit text, a raw error), kept for support: the sentence the person reads is a locale
 * key, and this line folds the technical text under "Technical details", shown as it was written.
 */
export function TechnicalDetails({ text }: { text?: string | null }) {
  const localize = useLocalize();
  if (!text) {
    return null;
  }
  return (
    <details className="text-text-secondary mt-1 text-xs">
      <summary className="focus-visible:ring-ring-primary cursor-pointer rounded-sm py-1 focus-visible:ring-2 focus-visible:outline-none">
        {localize('com_tenant_settings_technical_details')}
      </summary>
      <p className="mt-1 font-mono break-words whitespace-pre-wrap">{text}</p>
    </details>
  );
}

/** What specialists may open and nobody needs: the raw fields behind an area, under a plain "Advanced" heading. */
export function Disclosure({ children }: { children: ReactNode }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <section className="border-border-light mt-10 rounded-lg border">
      <button
        type="button"
        className="hover:bg-surface-hover flex min-h-11 w-full items-center justify-between gap-2 rounded-lg px-4 text-left text-sm font-medium transition-colors duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        <span>
          {localize('com_tenant_settings_advanced')}
          <span className="text-text-secondary ml-2 text-xs font-normal">
            {localize('com_tenant_settings_advanced_help')}
          </span>
        </span>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'text-text-secondary h-4 w-4 shrink-0 motion-safe:transition-transform motion-safe:duration-200',
            open && 'rotate-180',
          )}
        />
      </button>
      {open ? (
        <div id={id} className={cn('border-border-light border-t px-4 pb-2', ENTER)}>
          {children}
        </div>
      ) : null}
    </section>
  );
}

/**
 * A small dialog that walks through one task: "Step 2 of 3", a heading per step, the step's own content, and the footer's
 * buttons (Back, Next, Save). It opens and closes with a short fade; a step slides in on its own.
 */
export function StepDialog({
  open,
  onOpenChange,
  title,
  stepTitle,
  step,
  steps,
  children,
  footer,
  wide,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  stepTitle?: string;
  step: number;
  steps: number;
  children: ReactNode;
  footer: ReactNode;
  /** A dialog that holds a long text (a skill's body) is wider than a small form. */
  wide?: boolean;
}) {
  const localize = useLocalize();
  return (
    <OGDialog open={open} onOpenChange={onOpenChange}>
      <OGDialogContent
        className={cn(
          'border-border-light bg-surface-primary text-text-primary max-h-[90dvh] w-[calc(100vw-1.5rem)] overflow-y-auto rounded-lg border p-0',
          wide ? 'max-w-3xl' : 'max-w-lg',
        )}
        showCloseButton
      >
        <div className="border-border-light border-b px-5 pt-5 pb-3">
          <OGDialogTitle className="text-base font-semibold">{title}</OGDialogTitle>
          <OGDialogDescription className="text-text-secondary mt-0.5 text-sm">
            {steps > 1
              ? localize('com_tenant_settings_step', { step: step + 1, steps })
              : (stepTitle ?? '')}
            {steps > 1 && stepTitle ? `: ${stepTitle}` : ''}
          </OGDialogDescription>
          {steps > 1 ? (
            <div className="mt-3 flex gap-1.5" aria-hidden="true">
              {Array.from({ length: steps }, (_, i) => (
                <span
                  key={i}
                  className={cn(
                    'bg-surface-tertiary h-1 flex-1 rounded-full motion-safe:transition-colors motion-safe:duration-200',
                    i <= step && 'bg-status-success',
                  )}
                />
              ))}
            </div>
          ) : null}
        </div>
        <div key={step} className={cn('flex flex-col gap-3 px-5 py-4', ENTER)}>
          {children}
        </div>
        <div className="border-border-light bg-surface-primary sticky bottom-0 flex flex-wrap justify-end gap-2 border-t px-5 py-3">
          {footer}
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}

/** The dialog's Back / Next / Save row. */
export function StepButtons({
  step,
  last,
  canNext,
  canSave = true,
  busy,
  onBack,
  onNext,
  onSave,
  onCancel,
  saveLabel,
}: {
  step: number;
  last: boolean;
  canNext: boolean;
  /** Whether the last step's button shows: a step whose judgement refused has nothing to apply. Defaults to true. */
  canSave?: boolean;
  busy?: boolean;
  onBack: () => void;
  onNext: () => void;
  onSave: () => void;
  onCancel: () => void;
  saveLabel?: string;
}) {
  const localize = useLocalize();
  return (
    <>
      <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onCancel}>
        {localize('com_ui_cancel')}
      </Button>
      {step > 0 ? (
        <Button type="button" variant="outline" className="min-h-11" onClick={onBack}>
          {localize('com_tenant_settings_back')}
        </Button>
      ) : null}
      {last && canSave ? (
        <Button type="button" className={SAVE} loading={busy} disabled={!canNext} onClick={onSave}>
          {saveLabel ?? localize('com_tenant_settings_save')}
        </Button>
      ) : null}
      {last ? null : (
        <Button type="button" className="min-h-11" disabled={!canNext} onClick={onNext}>
          {localize('com_tenant_settings_next')}
        </Button>
      )}
    </>
  );
}

/**
 * One setting of a form on the frame's form width (2026-12-01, one frame): its label and words beside the control from the tablet width up, stacked
 * above it on a phone. The label's id is the control's accessible name where the control is not a native field.
 */
export function SettingRow({
  label,
  labelId,
  htmlFor,
  help,
  helpId,
  dirty,
  children,
  problem,
}: {
  label: ReactNode;
  labelId?: string;
  htmlFor?: string;
  help?: ReactNode;
  helpId?: string;
  dirty?: boolean;
  children: ReactNode;
  /** An inline problem, in words, under the control. */
  problem?: string | null;
}) {
  const Label = htmlFor ? 'label' : 'span';
  return (
    <div className="flex flex-col gap-1.5 py-3 md:grid md:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] md:items-start md:gap-x-6">
      <div className="min-w-0">
        <Label
          id={labelId}
          {...(htmlFor ? { htmlFor } : {})}
          className="text-text-primary text-sm font-medium"
        >
          {label}
          {dirty ? (
            <span className="text-text-secondary ml-2 text-xs" aria-hidden="true">
              *
            </span>
          ) : null}
        </Label>
        {help ? (
          <p id={helpId} className="text-text-secondary mt-0.5 text-xs">
            {help}
          </p>
        ) : null}
      </div>
      <div className="min-w-0">
        {children}
        {problem ? (
          <p role="alert" className="text-status-error mt-1.5 text-xs">
            {problem}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** A labelled text control with its help, its inline problem and (optionally) an example, for dialogs and forms. */
export function FormRow({
  label,
  help,
  problem,
  htmlFor,
  children,
}: {
  label: string;
  help?: ReactNode;
  problem?: string | null;
  htmlFor: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={htmlFor} className="text-sm font-medium">
        {label}
      </label>
      {help ? (
        <p id={`${htmlFor}-help`} className="text-text-secondary text-xs">
          {help}
        </p>
      ) : null}
      {children}
      {problem ? (
        <p id={`${htmlFor}-problem`} role="alert" className="text-status-error text-xs">
          {problem}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Copies a sign-in link, so the person can open it in another browser or Chrome profile than this one. Where the page has no
 * clipboard, or the browser refuses the copy, the link is shown in a field to copy by hand.
 */
export function CopyLink({ link, label }: { link: string; label?: string }) {
  const localize = useLocalize();
  const [state, setState] = useState<'idle' | 'copied' | 'manual'>('idle');
  useEffect(() => setState('idle'), [link]);
  const copy = () => {
    const writing = navigator.clipboard?.writeText(link);
    if (!writing) return setState('manual');
    writing.then(
      () => setState('copied'),
      () => setState('manual'),
    );
  };
  const copied = state === 'copied';
  return (
    <>
      <Button type="button" variant="outline" className="min-h-11" onClick={copy}>
        {copied ? (
          <Check className="mr-1.5 h-4 w-4" aria-hidden="true" />
        ) : (
          <Copy className="mr-1.5 h-4 w-4" aria-hidden="true" />
        )}
        {copied ? localize('com_ui_copied') : (label ?? localize('com_ui_copy_link'))}
      </Button>
      {state === 'manual' ? (
        <Input
          readOnly
          dir="ltr"
          autoComplete="off"
          spellCheck={false}
          aria-label={localize('com_tenant_settings_signin_link')}
          className={`${CONTROL} min-w-0 basis-full font-mono text-xs`}
          value={link}
          onFocus={(event) => event.currentTarget.select()}
        />
      ) : null}
      <span role="status" className="sr-only">
        {copied ? localize('com_ui_copied') : ''}
      </span>
    </>
  );
}

export const CONTROL = 'h-11 rounded-lg border border-border-medium bg-surface-secondary';
export const SELECT =
  'h-11 w-full rounded-lg border border-border-medium bg-surface-secondary px-3 text-sm';

/** An area while it loads: the shared mark, centred, and its late line (`components/Loading`). */
export function AreaLoading() {
  const localize = useLocalize();
  return <Loading label={localize('com_tenant_settings_loading')} />;
}
