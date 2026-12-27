/**
 * TENANT-ONLY. One message as it will look: a bubble written in place, or a mail's formatted body; what goes with it (files, the
 * message it answers), an arrow that sends it alone, and what became of it.
 */
import { memo, useContext, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUp, Check, Clock, Paperclip, TriangleAlert } from 'lucide-react';
import TextareaAutosize from 'react-textarea-autosize';
import { Button } from '@librechat/client';
import {
  attachmentsOf,
  canEdit,
  detailsOf,
  emptiable,
  isHtml,
  scheduledAt,
  subjectOf,
  textOf,
} from './model';
import { MailFrame, mailDocument } from './formatted';
import { visible } from './addresses';
import type { SendItem } from './model';
import { ChatContext } from '~/Providers/ChatContext';
import { cn, formatDay, formatTime } from '~/utils';
import { useLocalize } from '~/hooks';

/** Rows of a text before the rest waits behind "Show all". */
const CLAMPED_ROWS = 10;
const CLAMPED_CHARS = 600;

const BUBBLE =
  'w-full min-w-0 rounded-2xl rounded-br-sm bg-status-success-subtle px-3.5 py-2.5 text-base leading-6 text-text-primary [overflow-wrap:anywhere] md:text-sm';
/** A mail's body is a page on a plain ground, not a bubble of a chat. */
const PAGE =
  'w-full min-w-0 rounded-xl border border-border-medium bg-surface-primary px-3.5 py-2.5 text-base leading-6 text-text-primary [overflow-wrap:anywhere] md:text-sm';
const FIELD_FOCUS =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring-primary';
const QUIET_BUTTON = 'min-h-11';

/** The names of the files this conversation holds, by id: what an attachment written as `{ "file_id": ... }` will be sent as. */
function useConversationFileNames(item: SendItem): ReadonlyMap<string, string> {
  const chat = useContext(ChatContext);
  const names = new Map<string, string>();
  if (!(item.message.fields.attachments ?? []).some((arg) => item.args[arg] != null)) {
    return names;
  }
  for (const message of chat?.getMessages?.() ?? []) {
    for (const file of [...(message.files ?? []), ...(message.attachments ?? [])]) {
      const record = file as { file_id?: unknown; filename?: unknown };
      if (typeof record.file_id === 'string' && typeof record.filename === 'string') {
        names.set(record.file_id, record.filename);
      }
    }
  }
  return names;
}

const sizeOf = (bytes: number): string =>
  bytes >= 1_000_000
    ? `${(bytes / 1_000_000).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1000))} KB`;

/** A mail's formatted body, with every address a link would open and a way to change its words. */
function MailBody({
  text,
  editable,
  label,
  keepsBreaks,
  onChange,
}: {
  text: string;
  editable: boolean;
  label: string;
  /** A message that is not a mail keeps its own line breaks. */
  keepsBreaks: boolean;
  onChange: (value: string) => void;
}) {
  const localize = useLocalize();
  const bodyId = useId();
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const image = localize('com_ui_message_html_image');
  const hidden = localize('com_ui_message_html_hidden');
  const mail = useMemo(
    () => mailDocument(text, { image, hidden }, visible, keepsBreaks),
    [text, image, hidden, keepsBreaks],
  );
  const long = text.length > CLAMPED_CHARS;
  const asSource = editing || mail == null;
  return (
    <div className="border-border-medium bg-surface-primary min-w-0 flex-1 rounded-xl border p-1">
      {asSource ? (
        <TextareaAutosize
          aria-label={label}
          value={text}
          readOnly={!editable}
          maxRows={CLAMPED_ROWS * 2}
          onChange={(event) => onChange(event.target.value)}
          className={cn(
            'text-text-primary w-full resize-none rounded-lg bg-transparent px-2.5 py-2 font-mono text-base leading-6 md:text-xs',
            FIELD_FOCUS,
          )}
        />
      ) : (
        <div id={bodyId} className={cn('min-w-0', !expanded && long && 'max-h-60 overflow-hidden')}>
          <MailFrame srcDoc={mail.srcDoc} title={label} />
        </div>
      )}
      {!asSource && mail.hidden && (
        <p className="text-text-secondary flex items-start gap-1.5 px-2.5 py-1 text-xs">
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          {localize('com_ui_message_html_hidden_note')}
        </p>
      )}
      {!asSource && mail.links.length > 0 && (
        <ul className="text-text-secondary space-y-0.5 px-2.5 py-1 text-xs [overflow-wrap:anywhere]">
          {mail.links.map((link, index) => (
            <li key={`${link.href}-${index}`}>{`${visible(link.text)} → ${link.href}`}</li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-1">
        {!asSource && long && (
          <Button
            type="button"
            variant="quiet"
            size="sm"
            className={QUIET_BUTTON}
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => setExpanded((open) => !open)}
          >
            {localize(expanded ? 'com_ui_message_show_less' : 'com_ui_message_show_all')}
          </Button>
        )}
        {editable && mail != null && (
          <Button
            type="button"
            variant="quiet"
            size="sm"
            className={QUIET_BUTTON}
            onClick={() => setEditing((open) => !open)}
          >
            {localize(editing ? 'com_ui_message_edit_done' : 'com_ui_message_edit')}
          </Button>
        )}
      </div>
    </div>
  );
}

/** A plain text, written in place while it waits; a long one shows its first rows. */
function TextBody({
  text,
  editable,
  label,
  dimmed,
  page,
  onChange,
  onEmptied,
}: {
  text: string;
  editable: boolean;
  label: string;
  dimmed: boolean;
  /** Drawn as a mail's page. */
  page: boolean;
  onChange: (value: string) => void;
  onEmptied?: () => void;
}) {
  const localize = useLocalize();
  const bodyId = useId();
  const [expanded, setExpanded] = useState(false);
  const long = text.length > CLAMPED_CHARS || text.split('\n').length > CLAMPED_ROWS;
  const ground = page ? PAGE : BUBBLE;
  return (
    <div className="min-w-0 flex-1">
      {editable ? (
        <TextareaAutosize
          id={bodyId}
          aria-label={label}
          value={text}
          maxRows={long && !expanded ? CLAMPED_ROWS : undefined}
          onChange={(event) => onChange(event.target.value)}
          onBlur={(event) => {
            if (event.currentTarget.value.trim() === '') {
              onEmptied?.();
            }
          }}
          /* Room under it for the buttons that stay in sight while it is written with the keyboard open. */
          className={cn(ground, FIELD_FOCUS, 'block min-h-11 resize-none scroll-mt-2 scroll-mb-24')}
        />
      ) : (
        <p
          id={bodyId}
          className={cn(
            ground,
            'whitespace-pre-wrap',
            long && !expanded && 'line-clamp-10',
            dimmed && 'opacity-75',
          )}
        >
          {text}
        </p>
      )}
      {long && (
        <Button
          type="button"
          variant="quiet"
          size="sm"
          className={QUIET_BUTTON}
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setExpanded((open) => !open)}
        >
          {localize(expanded ? 'com_ui_message_show_less' : 'com_ui_message_show_all')}
        </Button>
      )}
    </div>
  );
}

export interface MessageItemProps {
  item: SendItem;
  /** Its place in the card, from 1. */
  position: number;
  /** More than one message in the card: each gets its own arrow and its own place in line. */
  several: boolean;
  /** Its subject is not the card's heading, so it is drawn with the message. */
  ownSubject: boolean;
  /** Nothing can be pressed: another decision is on its way, or the card only records. */
  locked: boolean;
  /** Another message still waits beside it, so emptying this one takes it out. */
  removable: boolean;
  onEdit: (item: SendItem, arg: string, value: string) => void;
  onRemove: (item: SendItem) => void;
  onSend: (item: SendItem) => void;
  /** Send one that may have left, knowing it may arrive twice. */
  onSendAgain: (item: SendItem) => void;
}

function MessageItem({
  item,
  position,
  several,
  ownSubject,
  locked,
  removable,
  onEdit,
  onRemove,
  onSend,
  onSendAgain,
}: MessageItemProps) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const { status, message } = item;
  const textArg = message.fields.text;
  const subjectArg = message.fields.subject;
  const text = textOf(item);
  const subject = subjectOf(item);
  const known = useConversationFileNames(item);
  const files = attachmentsOf(item, localize('com_ui_message_attachment_unnamed'), known);
  const editable = !locked && canEdit(item, textArg);
  const label = localize('com_ui_send_card_message', { 0: position });
  const gone = status === 'dropped';
  const mayHaveLeft = status === 'waiting' && message.unknown != null;
  const blank = textArg != null && text.trim() === '' && emptiable(item);
  const details = detailsOf(item, localize);
  const at = scheduledAt(item);

  let body: React.ReactNode = null;
  if (textArg == null) {
    /* A forward says so; a card of a contact or a template is what its details list. */
    body =
      message.fields.reply == null ? null : (
        <p className={cn(BUBBLE, 'italic')}>{localize('com_ui_send_card_forward')}</p>
      );
  } else if (isHtml(item)) {
    body = (
      <MailBody
        text={text}
        editable={editable}
        label={label}
        keepsBreaks={subjectArg == null}
        onChange={(value) => onEdit(item, textArg, value)}
      />
    );
  } else {
    body = (
      <TextBody
        text={text}
        editable={editable}
        label={label}
        dimmed={status === 'sending' || status === 'sent'}
        page={subjectArg != null}
        onChange={(value) => onEdit(item, textArg, value)}
        onEmptied={removable && emptiable(item) ? () => onRemove(item) : undefined}
      />
    );
  }

  let failure: string | undefined;
  if (status === 'failed' || (status === 'waiting' && message.failed != null)) {
    failure =
      message.failed == null
        ? localize('com_ui_send_card_not_sent')
        : localize('com_ui_send_card_failed', { 0: visible(message.failed).slice(0, 300) });
  }
  let note: string | undefined;
  const mail = subjectArg != null;
  /* With no result it was never tried: nothing before it held it back. */
  const held = status === 'not_sent' && (item.output ?? '') !== '';
  if (held || (status === 'waiting' && message.stopped === true)) {
    note = localize('com_ui_send_card_stopped');
  } else if (item.closed === true && status === 'unknown') {
    note = localize(mail ? 'com_ui_send_card_closed_mail' : 'com_ui_send_card_closed');
  } else if (status === 'unknown' || mayHaveLeft) {
    note = localize(mail ? 'com_ui_send_card_unknown_mail' : 'com_ui_send_card_unknown');
  } else if (gone || status === 'not_sent') {
    note = localize('com_ui_send_card_not_sent');
  }

  let mark: React.ReactNode = null;
  let said: string | undefined;
  if (status === 'sending') {
    mark = <Clock aria-hidden="true" className="text-text-secondary size-5" />;
    said = localize('com_ui_send_card_sending');
  } else if (status === 'sent') {
    mark = <Check aria-hidden="true" className="text-status-success size-5" />;
    said = localize('com_ui_send_card_sent');
  }

  return (
    <li className="min-w-0" data-testid="send-message" data-status={status}>
      {ownSubject && subject != null && (
        <>
          {!locked && subjectArg != null && canEdit(item, subjectArg) ? (
            <input
              aria-label={localize('com_ui_send_card_subject_of', { 0: position })}
              value={subject}
              onChange={(event) => onEdit(item, subjectArg, event.target.value)}
              className={cn(
                'text-text-primary mb-1 min-h-11 w-full rounded-md bg-transparent text-base font-semibold md:text-sm',
                FIELD_FOCUS,
              )}
            />
          ) : (
            <p className="text-text-primary mb-1 text-sm font-semibold [overflow-wrap:anywhere]">
              {visible(subject)}
            </p>
          )}
        </>
      )}
      <div className={cn('flex items-center gap-1', gone && 'line-through opacity-60')}>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          {body}
          {at != null && (
            <p className="text-text-primary text-sm" data-testid="send-at">
              {localize('com_ui_send_card_at', {
                0:
                  typeof at === 'string'
                    ? at
                    : `${formatDay(at, i18n.language)}, ${formatTime(at, i18n.language)}`,
              })}
            </p>
          )}
          {details.length > 0 && (
            <dl className="text-text-secondary text-xs leading-5 [overflow-wrap:anywhere]">
              {details.map((detail, index) => (
                <div key={`${detail.name}-${index}`} className="flex flex-wrap gap-x-1">
                  <dt>{`${detail.name}:`}</dt>
                  <dd className="text-text-primary min-w-0 whitespace-pre-wrap">
                    {typeof detail.value === 'boolean'
                      ? localize(detail.value ? 'com_ui_yes' : 'com_ui_no')
                      : detail.value}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </div>
        {several && (
          <span className="flex size-11 shrink-0 items-center justify-center">
            {status === 'waiting' && !mayHaveLeft ? (
              <Button
                type="button"
                variant="quiet"
                size="icon"
                className="size-11"
                aria-label={localize('com_ui_send_card_arrow', { 0: position })}
                disabled={locked || !item.answerable || blank}
                onClick={() => onSend(item)}
              >
                <ArrowUp aria-hidden="true" className="size-5" />
              </Button>
            ) : (
              mark
            )}
          </span>
        )}
      </div>
      {files.length > 0 && (
        <ul
          className="mt-1.5 flex flex-wrap gap-1.5"
          aria-label={localize('com_ui_message_attachments')}
        >
          {files.map((file, index) => (
            <li
              key={`${file.name}-${index}`}
              className="border-border-medium text-text-primary flex min-w-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-xs"
            >
              <Paperclip aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {file.missing === true
                  ? localize('com_ui_send_card_file_missing', { 0: file.name })
                  : file.name}
                {file.as != null && (
                  <span className="text-text-secondary block">
                    {localize('com_ui_send_card_file_as', { 0: file.as })}
                  </span>
                )}
                {file.more?.map((detail, at) => (
                  <span key={`${detail.name}-${at}`} className="text-text-secondary block">
                    {`${detail.name}: ${
                      typeof detail.value === 'boolean'
                        ? localize(detail.value ? 'com_ui_yes' : 'com_ui_no')
                        : detail.value
                    }`}
                  </span>
                ))}
              </span>
              {file.bytes != null && (
                <span className="text-text-secondary shrink-0">{sizeOf(file.bytes)}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {files
        .filter((file) => file.from != null)
        .map((file, index) => (
          <p
            key={`${file.from}-${index}`}
            className="text-text-primary mt-1 flex items-start gap-1.5 text-xs"
            data-testid="send-warning"
          >
            <TriangleAlert
              aria-hidden="true"
              className="text-status-warning mt-0.5 size-3.5 shrink-0"
            />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {localize('com_ui_send_card_outside', { 0: file.from ?? '' })}
            </span>
          </p>
        ))}
      {textArg != null &&
        message.fields.reply != null &&
        item.args[message.fields.reply] != null && (
          <p className="text-text-secondary mt-1 text-xs">{localize('com_ui_send_card_reply')}</p>
        )}
      {failure != null && (
        <p role="alert" className="text-status-error mt-1 flex items-start gap-1.5 text-sm">
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 [overflow-wrap:anywhere]">{failure}</span>
        </p>
      )}
      {note != null && (
        <p
          role={item.closed === true ? 'alert' : undefined}
          className="text-text-secondary mt-1 text-sm"
        >
          {note}
        </p>
      )}
      {mayHaveLeft && (
        <Button
          type="button"
          variant="outline"
          className="mt-1 h-auto min-h-11 whitespace-normal"
          disabled={locked || !item.answerable || blank}
          onClick={() => onSendAgain(item)}
          data-testid="send-again"
        >
          {localize('com_ui_send_card_again')}
        </Button>
      )}
      {said != null && (
        <p className={cn('text-text-secondary mt-1 text-sm', several && 'sr-only')}>{said}</p>
      )}
    </li>
  );
}

export default memo(MessageItem);
