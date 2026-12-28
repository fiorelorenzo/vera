/**
 * TENANT-ONLY. The card of one or several messages (docs/develop/head/approvals.md, "The message card"): a header per recipient,
 * each message as it will look, one button that sends them all in order and, once nothing waits, one line that opens to what was
 * sent. It draws what it is given and reports what was pressed; it posts nothing itself.
 */
import GuideHelp from '~/components/Guide/GuideHelp';
import { useId, useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CardButton, CardFolded, CardFrame } from '@librechat/chat/components';
import type { CardState } from '@librechat/chat/components';
import { groupSends, isBlank, personWords, recipientsOf } from './model';
import type { SendGroup, SendItem } from './model';
import GroupHeader from './GroupHeader';
import MessageItem from './MessageItem';
import { useLocalize } from '~/hooks';
import { formatTime } from '~/utils';

export interface SendCardProps {
  items: SendItem[];
  /** The last answer could not be posted. */
  problem?: boolean;
  onEdit: (item: SendItem, arg: string, value: string) => void;
  onRemove: (item: SendItem) => void;
  /** Send these, in the order given. */
  onSend: (items: SendItem[]) => void;
  /** Send one that may have left, knowing it may arrive twice. */
  onSendAgain: (item: SendItem) => void;
  /** Take these out: they are never sent. */
  onDiscard: (items: SendItem[]) => void;
}

const nothing = () => undefined;

function Groups({
  groups,
  several,
  locked,
  onEdit,
  onRemove,
  onSend,
  onSendAgain,
}: {
  groups: SendGroup[];
  several: boolean;
  locked: boolean;
  onEdit: SendCardProps['onEdit'];
  onRemove: SendCardProps['onRemove'];
  onSend: (item: SendItem) => void;
  onSendAgain: (item: SendItem) => void;
}) {
  let position = 0;
  const waitingCount = groups.reduce(
    (count, group) => count + group.items.filter((item) => item.status === 'waiting').length,
    0,
  );
  return groups.map((group, index) => (
    <div
      key={group.items[0].id}
      /* The first header leaves its corner to the card's "?". */
      className={index > 0 ? 'border-border-light border-t' : '[&>*:first-child]:pr-12'}
    >
      <GroupHeader group={group} locked={locked} onEdit={onEdit} />
      <ol className="grid gap-2 px-3.5 pb-3">
        {group.items.map((item) => (
          <MessageItem
            key={item.id}
            item={item}
            position={++position}
            several={several}
            ownSubject={group.items.length > 1}
            locked={locked}
            removable={waitingCount > 1 && item.status === 'waiting'}
            onEdit={onEdit}
            onRemove={onRemove}
            onSend={onSend}
            onSendAgain={onSendAgain}
          />
        ))}
      </ol>
    </div>
  ));
}

/** The one line the card folds to once nothing waits and nothing is on its way. */
function Fold({ items, titleId }: { items: SendItem[]; titleId: string }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const sent = items.filter((item) => item.status === 'sent');
  const unknown = items.filter((item) => item.status === 'unknown');
  const notSent = items.length - sent.length - unknown.length;
  /** Mail wording only where every message the line speaks of is one: a mix reads as messages. */
  const allMail = (some: SendItem[]) => some.every((item) => item.message.fields.subject != null);

  let spoken = items;
  if (unknown.length > 0) {
    spoken = unknown;
  } else if (sent.length > 0) {
    spoken = sent;
  }
  const people = [
    ...new Set(
      spoken.flatMap((item) =>
        recipientsOf(item).to.map((each) => {
          const person = personWords(each, localize);
          const { name } = person;
          if (name == null) {
            return person.address;
          }
          /* A number stands beside the name: two people can carry one name. */
          return person.address.startsWith('+') ? `${name} \u00b7 ${person.address}` : name;
        }),
      ),
    ),
  ];
  let who = people[0] ?? items[0].message.label;
  if (people.length === 2) {
    who = localize('com_ui_send_card_both_people', { 0: people[0], 1: people[1] });
  } else if (people.length > 2) {
    who = localize('com_ui_send_card_many_people', { 0: people.length });
  }

  let title: string;
  let outcome: string | undefined;
  if (unknown.length > 0) {
    /* The doubt heads the line: a narrow screen cuts its end. */
    title = localize(
      allMail(unknown) ? 'com_ui_send_card_maybe_sent_mail' : 'com_ui_send_card_maybe_sent',
      { 0: who },
    );
  } else if (sent.length === 0) {
    const many = items.length > 1;
    title = localize(many ? 'com_ui_send_card_none_sent_all' : 'com_ui_send_card_none_sent');
    outcome = localize(many ? 'com_ui_send_card_kept' : 'com_ui_send_card_kept_single');
  } else if (allMail(sent)) {
    title =
      sent.length === 1
        ? localize('com_ui_send_card_mail_sent', { 0: who })
        : localize('com_ui_send_card_mails_sent', { 0: sent.length, 1: who });
  } else {
    title =
      sent.length === 1
        ? localize('com_ui_send_card_one_sent', { 0: who })
        : localize('com_ui_send_card_all_sent', { 0: sent.length, 1: who });
  }
  if (notSent > 0 && (sent.length > 0 || unknown.length > 0)) {
    const left =
      notSent === 1
        ? localize('com_ui_send_card_left_out_single')
        : localize('com_ui_send_card_left_out', { 0: notSent });
    /* What did not leave heads the line, like a doubt: the end is what a narrow screen cuts. */
    if (unknown.length === 0) {
      outcome = title;
      title = left;
    } else {
      outcome = left;
    }
  }

  let state: CardState = 'done';
  if (sent.length < items.length) {
    state = items.every((item) => item.status === 'dropped') ? 'declined' : 'failed';
  }
  const at = sent.reduce((latest, item) => Math.max(latest, item.closedAt ?? 0), 0);

  return (
    <CardFrame
      state={state}
      tone="plain"
      labelledBy={titleId}
      testId="send-card"
      /* The folded line is the whole card: a target of 44 px. */
      className="[&_[data-testid=action-card-folded]_svg]:text-text-secondary px-3.5 py-0 [&_[data-testid=action-card-folded]]:min-h-11"
    >
      <span id={titleId} className="sr-only">
        {title}
      </span>
      {items.some((item) => item.closed === true) && (
        <p role="alert" className="text-text-primary pt-2 text-sm">
          {localize(allMail(items) ? 'com_ui_send_card_closed_mail' : 'com_ui_send_card_closed')}
        </p>
      )}
      <CardFolded
        title={title}
        state={state}
        outcome={outcome}
        stamp={at > 0 ? formatTime(new Date(at), i18n.language) : ''}
      >
        <div className="border-border-light -mx-3.5 border-t">
          <Groups
            groups={groupSends(items)}
            several={items.length > 1}
            locked
            onEdit={nothing}
            onRemove={nothing}
            onSend={nothing}
            onSendAgain={nothing}
          />
        </div>
      </CardFolded>
    </CardFrame>
  );
}

/**
 * A press takes away what was pressed (an arrow turns to a clock, the card to its line): the keyboard stays with the card, and
 * then on its folded line, instead of falling to the page.
 */
function KeepsFocus({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const held = useRef(false);
  useLayoutEffect(() => {
    const card = ref.current;
    if (card == null || !held.current) {
      return;
    }
    const line = card.querySelector<HTMLElement>('[data-testid="action-card-folded"]');
    const active = document.activeElement;
    const lost =
      active == null ||
      active === document.body ||
      (card.contains(active) && (active as HTMLButtonElement).disabled === true);
    if (lost || (line != null && active === card)) {
      (line ?? card).focus({ preventScroll: true });
    }
    held.current = line == null;
  });
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="focus-visible:ring-ring-primary rounded-xl focus:outline-none focus-visible:ring-2"
      onClickCapture={() => {
        held.current = true;
      }}
      onBlurCapture={(event) => {
        if (event.relatedTarget != null && !ref.current?.contains(event.relatedTarget as Node)) {
          held.current = false;
        }
      }}
    >
      {children}
    </div>
  );
}

export default function SendCard(props: SendCardProps) {
  return (
    <KeepsFocus>
      <CardBody {...props} />
    </KeepsFocus>
  );
}

function CardBody({
  items,
  problem = false,
  onEdit,
  onRemove,
  onSend,
  onSendAgain,
  onDiscard,
}: SendCardProps) {
  const localize = useLocalize();
  const titleId = useId();

  const shown = items.filter(
    (item) =>
      !(item.draft?.removed === true && (item.status === 'waiting' || item.status === 'dropped')),
  );
  const waiting = items.filter((item) => item.status === 'waiting');
  const sending = items.some((item) => item.status === 'sending');
  if (waiting.length === 0 && !sending) {
    return <Fold items={items} titleId={titleId} />;
  }

  /** Another decision is on its way, or the pause is not back yet: nothing can be pressed. */
  const locked = sending || waiting.some((item) => !item.answerable);
  /** One that may have left is in neither: it goes only by its own button, which says so. */
  const sendable = waiting.filter((item) => item.message.unknown == null);
  const toSend = sendable.filter((item) => item.draft?.removed !== true && !isBlank(item));
  const retry = sendable.some(
    (item) => item.message.failed != null || item.message.stopped === true,
  );
  const sentCount = shown.filter((item) => item.status === 'sent').length;

  let label = localize('com_ui_send_card_send');
  if (locked) {
    label = localize('com_ui_send_card_sending_all');
  } else if (retry) {
    label = localize('com_ui_send_card_retry');
  } else if (toSend.length === 2) {
    label = localize('com_ui_send_card_send_both');
  } else if (toSend.length > 2) {
    label = localize('com_ui_send_card_send_all', { 0: toSend.length });
  }

  return (
    <CardFrame
      state={locked ? 'working' : 'waiting'}
      labelledBy={titleId}
      testId="send-card"
      flush
      /* The frame clips by default, which would hold the buttons at the card's end instead of the screen's. */
      className="bg-surface-primary relative overflow-visible"
      motionKey={shown.length}
    >
      <h3 id={titleId} className="sr-only">
        {localize('com_ui_send_card_title')}
      </h3>
      <GuideHelp place="approvals" className="absolute top-1 right-1 z-10" />
      <Groups
        groups={groupSends(shown)}
        several={shown.length > 1}
        locked={locked}
        onEdit={onEdit}
        onRemove={onRemove}
        onSend={(item) => onSend([item])}
        onSendAgain={onSendAgain}
      />
      <p role="status" className="sr-only">
        {sending ? localize('com_ui_send_card_progress', { 0: sentCount, 1: shown.length }) : ''}
      </p>
      {problem && (
        <p role="alert" className="text-status-error px-3.5 pb-2 text-sm">
          {localize('com_ui_send_card_problem')}
        </p>
      )}
      <div
        role="group"
        aria-labelledby={titleId}
        /* Stays in sight while a long card is written in with the keyboard open. */
        className="border-border-light bg-surface-primary sticky bottom-0 flex flex-wrap gap-2 rounded-b-xl border-t px-3.5 py-3"
      >
        {(sendable.length > 0 || sending) && (
          <CardButton
            intent="primary"
            className="min-h-12 flex-1"
            disabled={locked || toSend.length === 0}
            onClick={() => onSend(sendable)}
            data-testid="send-all"
          >
            {label}
          </CardButton>
        )}
        {!sending && (
          <CardButton
            intent="secondary"
            className="min-h-12"
            disabled={locked}
            onClick={() => onDiscard(waiting)}
            data-testid="send-discard"
          >
            {localize('com_ui_send_card_discard')}
          </CardButton>
        )}
      </div>
    </CardFrame>
  );
}
