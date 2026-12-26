/**
 * TENANT-ONLY. One row of what waits for the person: one line closed; open, its sentences, facts and links, and one button per
 * action with what follows from it. A list that opens its rows in a sheet draws it twice: as a `line`, and in the sheet (`sheet`). The field for words shows only for the action that takes them, and words typed there are
 * never dropped by pressing another button. It draws the row it is given and depends on nothing around it, so any list may hold it.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button, disabledFillClasses } from '@librechat/client';
import { CardButton } from '@librechat/chat/components';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { InitiativeRow, RowAction } from './types';
import { sendOf, setSend, useSend } from './sends';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** A row that was acted on, or that ended elsewhere, says so this long before it asks its list to fold it away. */
export const SETTLED_LINGER_MS = 2000;
/** A row that took a sheet by itself takes no press this long: the finger was on its way to the one before. */
export const ARRIVAL_HOLD_MS = 400;

/** What was written on a row and not sent, kept in memory for the visit: the panel that held the row may be replaced or closed. */
const unsent = new Map<
  string,
  { typed: string; writing: string | null; editing: boolean; draft: Record<string, string> }
>();

const fieldClasses = cn(
  'border-border-medium bg-surface-primary text-text-primary mt-1 w-full resize-y rounded-md border px-3 py-2 text-base focus-visible:ring-ring-primary focus-visible:ring-2 focus-visible:outline-none motion-safe:transition-colors',
  disabledFillClasses,
);
const linkClasses =
  'text-text-primary rounded-sm text-sm font-medium underline underline-offset-4 focus-visible:ring-ring-primary focus-visible:ring-2 focus-visible:outline-none';
const lineClasses =
  'flex w-full min-w-0 items-center gap-3 px-3 py-3 text-left font-normal no-underline focus-visible:ring-ring-primary focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset hover:bg-surface-hover motion-safe:transition-colors';

export interface RowProps {
  row: InitiativeRow;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** It said what became of it: the list folds it away when that moves nothing under the person. */
  onSettled: () => void;
  /** Opened from outside (a notification): the line takes the keyboard. */
  takeFocus?: boolean;
  /** `line`: a title and one short line that open a sheet. `sheet`: the body of that sheet, its answers at the bottom. */
  layout?: 'inline' | 'line' | 'sheet';
  /** The sheet's title, which scrolls with the text, and what stands under its answers. */
  heading?: ReactNode;
  footer?: ReactNode;
  /** An action went through, with what the row now says of it. Called even when this row has left the page meanwhile. */
  onAnswered?: (said: string) => void;
  /** It arrived by itself where another row was: its first presses are not meant for it. */
  arrived?: boolean;
  /** A press of the sheet goes somewhere else: the sheet closes, its history entry taken by where it goes. */
  onLeave?: () => void;
}

export default function Row({
  row,
  open,
  onOpenChange,
  onSettled,
  takeFocus = false,
  layout = 'inline',
  heading,
  footer,
  onAnswered,
  arrived = false,
  onLeave,
}: RowProps) {
  const localize = useLocalize();
  const bodyId = useId();
  const fieldId = useId();
  const root = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const [sent, setSent] = useState<{ label: string; said?: string } | null>(null);
  const pending = useSend(row.id);
  const bornAt = useRef(Date.now());
  const held = () => arrived && Date.now() - bornAt.current < ARRIVAL_HOLD_MS;
  /** The action whose words are being written, once its field was asked for. */
  const [writing, setWriting] = useState(() => unsent.get(row.id)?.writing ?? null);
  const [typed, setTyped] = useState(() => unsent.get(row.id)?.typed ?? '');
  const [editing, setEditing] = useState(() => unsent.get(row.id)?.editing ?? false);
  const [draft, setDraft] = useState(() => unsent.get(row.id)?.draft ?? {});
  /** The field was just asked for, so it takes the keyboard; one that comes back with its words does not. */
  const asksForField = useRef(false);
  /** Its height while it could still be acted on: an ended row keeps it, so nothing under it moves. */
  const height = useRef(0);

  const textAction = row.actions.find((action) => action.text != null);
  /** A row answered only with words shows its field at once. */
  const onlyText = textAction != null && row.actions.length === 1;
  const fieldShown = textAction != null && (onlyText || writing === textAction.id);
  const busy = pending?.at === 'sending';
  let done: string | undefined;
  if (sent != null) {
    done = sent.said ?? localize('com_ui_row_done', { 0: sent.label });
  } else if (!busy) {
    /* While the person's own answer is out, its source closing the row is that answer arriving. */
    done = row.closed;
  }
  const ended = done != null;
  /** Whether the keyboard was on the row as it ended, read while its buttons are still on the page. */
  const hadFocus = useRef(false);
  const wasEnded = useRef(false);
  if (!wasEnded.current) {
    hadFocus.current = root.current?.contains(document.activeElement) === true;
  }

  useLayoutEffect(() => {
    if (!ended) {
      height.current = root.current?.offsetHeight ?? 0;
      return;
    }
    if (wasEnded.current) {
      return;
    }
    wasEnded.current = true;
    /* A button that left took the keyboard with it: it stays on the row. */
    if (hadFocus.current && root.current?.contains(document.activeElement) !== true) {
      line.current?.focus();
    }
  });

  /** A new function at each render of the list: the one of the moment the clock runs out is called. */
  const settle = useRef(onSettled);
  settle.current = onSettled;
  useEffect(() => {
    if (!ended) {
      return undefined;
    }
    const timer = window.setTimeout(() => settle.current(), SETTLED_LINGER_MS);
    return () => window.clearTimeout(timer);
  }, [ended]);

  useEffect(() => {
    /* A line has no field: what it read when it was drawn is not the newest. */
    if (layout === 'line') {
      return;
    }
    if (typed !== '' || Object.keys(draft).length > 0) {
      unsent.set(row.id, { typed, writing, editing, draft });
    } else {
      unsent.delete(row.id);
    }
  }, [layout, row.id, typed, writing, editing, draft]);

  useEffect(() => {
    if (takeFocus) {
      line.current?.focus();
    }
  }, [takeFocus]);

  useEffect(() => {
    if (writing != null && asksForField.current) {
      asksForField.current = false;
      field.current?.focus();
    }
  }, [writing]);

  const close = () => {
    onOpenChange(false);
    line.current?.focus();
  };

  const fail = (message: string) => setSend(row.id, { at: 'failed', message });
  const press = async (action: RowAction) => {
    /* Read where it is kept: another drawing of this row may have sent it since this one was drawn. */
    if (held() || sendOf(row.id)?.at === 'sending') {
      return;
    }
    const words = typed.trim();
    if (action.text != null) {
      if (!fieldShown) {
        setSend(row.id, null);
        asksForField.current = true;
        setWriting(action.id);
        return;
      }
      if (action.text.required && words === '') {
        fail(localize('com_ui_row_write_first'));
        field.current?.focus();
        return;
      }
    } else if (fieldShown && words !== '' && textAction != null) {
      fail(localize('com_ui_row_words_elsewhere', { 0: textAction.label }));
      return;
    }
    setSend(row.id, { at: 'sending', id: action.id });
    /** The buttons go with the answer: whoever pressed one with the keyboard stays on the row. */
    const hadKeyboard = root.current?.contains(document.activeElement) === true;
    try {
      await action.run({ ...(action.text != null && words !== '' && { text: words }), draft });
      const label = action.text != null && onlyText ? words : action.label;
      setSent({ label, said: action.said });
      setSend(row.id, null);
      unsent.delete(row.id);
      onAnswered?.(action.said ?? localize('com_ui_row_done', { 0: label }));
      setTyped('');
      setDraft({});
      if (hadKeyboard) {
        line.current?.focus();
      }
    } catch (error) {
      fail(error instanceof Error ? error.message : localize('com_ui_ask_error_unreachable'));
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && open) {
      event.stopPropagation();
      close();
    }
  };

  /** A run writes its own options: past a few words they stack at full width instead of sharing a line. In a sheet they always do. */
  const stacked =
    layout === 'sheet' || row.actions.some((action) => action.label.length > LONG_ACTION_CHARS);
  const quiet = row.state === 'done';
  /** A line has no body to say that an answer is out, or why it did not go. */
  let trouble: string | undefined;
  if (layout === 'line' && done == null && pending != null) {
    trouble = pending.at === 'sending' ? localize('com_ui_sending') : pending.message;
  }
  /** What became of it takes the place of what was said of it, so the row grows no line. */
  const meta = done ?? trouble ?? [row.voice, row.note].filter(Boolean).join(' · ');
  const text = (
    <>
      {layout !== 'line' && (
        <span
          aria-hidden="true"
          className={cn(
            'text-text-secondary grid shrink-0 place-items-center',
            quiet ? 'size-4' : 'border-border-light size-8 rounded-full border',
          )}
        >
          <row.icon className="size-4" />
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            'block [overflow-wrap:anywhere]',
            quiet ? 'text-text-secondary text-xs' : 'text-text-primary text-sm font-medium',
            !open && 'line-clamp-2',
          )}
        >
          {row.title}
        </span>
        {meta !== '' && (
          <span
            aria-live="polite"
            className={cn(
              'block truncate text-xs',
              trouble != null && !busy ? 'text-status-error' : 'text-text-secondary',
            )}
          >
            {meta}
          </span>
        )}
      </span>
    </>
  );

  const content = (
    <>
      {row.summary != null && <Summary text={row.summary} whole={layout === 'sheet'} />}
      {row.facts.length > 0 && (
        <dl className="mt-2 grid grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
          {row.facts.map((fact) => (
            <div key={fact.label} className="contents">
              <dt className="text-text-secondary">{fact.label}</dt>
              <dd className="text-text-primary [overflow-wrap:anywhere]">
                {Array.isArray(fact.value) ? (
                  <ul>
                    {fact.value.map((value, index) => (
                      <li key={`${index}:${value}`}>{value}</li>
                    ))}
                  </ul>
                ) : (
                  fact.value
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {row.links.length > 0 && (
        <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1">
          {row.links.map((link) => (
            <a
              key={link.url}
              href={link.url}
              target="_blank"
              rel="noopener noreferrer"
              className={linkClasses}
            >
              {link.label}
            </a>
          ))}
        </p>
      )}
      {row.items != null && (
        <ul className="mt-2 flex flex-col gap-3">
          {row.items.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="min-w-0 flex-1 basis-48">
                <span className="text-text-primary block text-sm [overflow-wrap:anywhere]">
                  {item.title}
                </span>
                <span className="text-text-secondary block text-xs">{item.note}</span>
              </span>
              {item.link != null && (
                <a
                  href={item.link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={linkClasses}
                >
                  {item.link.label}
                </a>
              )}
              {item.action != null && (
                <Button type="button" variant="ghost" size="sm" onClick={item.action.run}>
                  {item.action.label}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {row.toggle != null && (
        <label className="text-text-secondary mt-3 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={row.toggle.checked}
            onChange={(event) => row.toggle?.onChange(event.target.checked)}
          />
          {row.toggle.label}
        </label>
      )}
      {done == null && row.draft != null && row.draft.length > 0 && (
        <DraftFields
          fields={row.draft}
          editing={editing}
          disabled={busy}
          values={draft}
          onEdit={() => setEditing(true)}
          onChange={(name, value) => setDraft((current) => ({ ...current, [name]: value }))}
        />
      )}
      {done == null && fieldShown && textAction?.text != null && (
        <div className="mt-3">
          <label htmlFor={fieldId} className="text-text-primary block text-sm font-medium">
            {textAction.text.label}
          </label>
          <textarea
            ref={field}
            id={fieldId}
            rows={3}
            maxLength={textAction.text.maxLength}
            value={typed}
            disabled={busy}
            onChange={(event) => {
              setTyped(event.target.value);
              if (!busy) {
                setSend(row.id, null);
              }
            }}
            className={fieldClasses}
          />
        </div>
      )}
    </>
  );
  const answers = done == null && row.actions.length > 0 && (
    <div
      className={cn(
        'mt-3 flex flex-col gap-3',
        !stacked && 'sm:flex-row sm:flex-wrap sm:items-start',
      )}
    >
      {row.actions.map((action, index) => {
        const describedBy = `${bodyId}-${index}`;
        const pressed = pending?.at === 'sending' && pending.id === action.id;
        return (
          <div key={action.id} className={cn('flex flex-col gap-1', !stacked && 'sm:max-w-48')}>
            {action.to != null ? (
              /** A press that only goes somewhere is a link: it can be opened in a new tab. */
              <Button
                asChild
                variant="primary"
                className={cn(
                  'h-auto min-h-10 w-full text-center [overflow-wrap:anywhere] whitespace-normal',
                  !stacked && 'sm:w-auto sm:self-start',
                )}
              >
                <Link
                  to={action.to}
                  replace={layout === 'sheet'}
                  onClick={(event) => {
                    if (held()) {
                      event.preventDefault();
                      return;
                    }
                    onLeave?.();
                  }}
                >
                  {action.label}
                </Link>
              </Button>
            ) : (
              <CardButton
                intent={index === 0 ? 'primary' : 'secondary'}
                className={cn(
                  'h-auto min-h-10 w-full [overflow-wrap:anywhere] whitespace-normal',
                  !stacked && 'sm:w-auto sm:self-start',
                )}
                aria-describedby={action.consequence != null ? describedBy : undefined}
                disabled={busy && !pressed}
                loading={pressed}
                onClick={() => void press(action)}
              >
                {action.label}
              </CardButton>
            )}
            {action.consequence != null && (
              <span id={describedBy} className="text-text-secondary text-xs">
                {action.consequence}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
  const problem = done == null && pending?.at === 'failed' && (
    <p role="alert" className="text-status-error mt-3 text-sm">
      {pending.message}
    </p>
  );

  if (row.opens !== 'here') {
    return (
      <div ref={root} data-testid="row" data-row-id={row.id}>
        <Link to={row.opens.to} className={lineClasses}>
          {text}
          <ChevronRight aria-hidden="true" className="text-text-secondary size-4 shrink-0" />
        </Link>
      </div>
    );
  }

  if (layout === 'sheet') {
    return (
      <div ref={root} data-row-id={row.id} className="flex min-h-0 flex-1 flex-col">
        <div
          data-sheet-scroll=""
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4"
        >
          {heading}
          {content}
        </div>
        <div className="border-border-light mb-[max(0.75rem,var(--keyboard-safe-bottom,env(safe-area-inset-bottom)))] flex shrink-0 flex-col border-t px-4 pt-1">
          {done != null && (
            <p role="status" className="text-text-primary py-3 text-center text-sm font-medium">
              {done}
            </p>
          )}
          {problem}
          {answers}
          {footer}
        </div>
      </div>
    );
  }

  if (layout === 'line') {
    return (
      <div ref={root} data-testid="row" data-row-id={row.id}>
        <button
          ref={line}
          type="button"
          aria-haspopup="dialog"
          onClick={() => onOpenChange(true)}
          className={cn(lineClasses, 'min-h-15')}
        >
          {text}
          <ChevronRight aria-hidden="true" className="text-text-secondary size-4 shrink-0" />
        </button>
      </div>
    );
  }

  return (
    <div
      ref={root}
      data-testid="row"
      data-row-id={row.id}
      style={ended && open && height.current > 0 ? { minHeight: height.current } : undefined}
      onKeyDown={onKeyDown}
    >
      <button
        ref={line}
        type="button"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        onClick={() => onOpenChange(!open)}
        className={cn(lineClasses, quiet && 'gap-2 rounded-lg py-1.5')}
      >
        {text}
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'text-text-secondary size-4 shrink-0 motion-safe:transition-transform',
            open && 'rotate-180',
          )}
        />
      </button>
      {open && (
        <div
          id={bodyId}
          className={cn('px-3 pb-4', quiet ? 'pl-9' : 'sm:pl-14')}
          data-testid="row-body"
        >
          {content}
          {answers}
          {problem}
        </div>
      )}
    </div>
  );
}

/** A row open in place shows this much of a long text and a press for the rest; a sheet scrolls as a whole. */
function Summary({ text, whole }: { text: string; whole: boolean }) {
  const localize = useLocalize();
  const ref = useRef<HTMLParagraphElement>(null);
  const [long, setLong] = useState(false);
  const [all, setAll] = useState(false);
  const folded = !whole && !all;
  useLayoutEffect(() => {
    const paragraph = ref.current;
    if (paragraph == null || !folded) {
      return undefined;
    }
    const measure = () => setLong(paragraph.scrollHeight > paragraph.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(paragraph);
    return () => observer.disconnect();
  }, [text, folded]);
  return (
    <>
      <p
        ref={ref}
        className={cn(
          'text-text-primary text-sm [overflow-wrap:anywhere] whitespace-pre-wrap',
          folded && 'line-clamp-8',
        )}
      >
        {text}
      </p>
      {!whole && long && !all && (
        <button type="button" className={cn(linkClasses, 'mt-1')} onClick={() => setAll(true)}>
          {localize('com_ui_show_all')}
        </button>
      )}
    </>
  );
}

function DraftFields({
  fields,
  editing,
  disabled,
  values,
  onEdit,
  onChange,
}: {
  fields: NonNullable<InitiativeRow['draft']>;
  editing: boolean;
  disabled: boolean;
  values: Record<string, string>;
  onEdit: () => void;
  onChange: (name: string, value: string) => void;
}) {
  const localize = useLocalize();
  const id = useId();
  if (!editing) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="mt-2"
        disabled={disabled}
        onClick={onEdit}
      >
        {localize('com_ui_ask_gate_edit')}
      </Button>
    );
  }
  return (
    <div className="mt-3 space-y-2">
      {fields.map((field) => {
        const props = {
          id: `${id}-${field.name}`,
          maxLength: field.maxLength,
          value: values[field.name] ?? field.value,
          disabled,
          className: fieldClasses,
        };
        return (
          <div key={field.name}>
            <label htmlFor={props.id} className="text-text-primary block text-sm font-medium">
              {field.label}
            </label>
            {(field.maxLength ?? 0) > ONE_LINE_CHARS ? (
              <textarea
                rows={8}
                {...props}
                onChange={(event) => onChange(field.name, event.target.value)}
              />
            ) : (
              <input
                type="text"
                {...props}
                onChange={(event) => onChange(field.name, event.target.value)}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

/** A field that may take more than this is written over several lines. */
const ONE_LINE_CHARS = 200;
const LONG_ACTION_CHARS = 32;
