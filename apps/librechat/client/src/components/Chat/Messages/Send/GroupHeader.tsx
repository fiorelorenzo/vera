/**
 * TENANT-ONLY. Where a group of messages goes: the channel's logo, who it is and, under the name, where it really goes. A mail
 * with one message is headed by its subject. What the head lets the person change is a field.
 */
import { useState } from 'react';
import { MessageSquare, TriangleAlert } from 'lucide-react';
import { useLogo } from '~/components/Logo/logo';
import { resolveConnector, useMCPConnectors } from '~/hooks/MCP/useMCPConnectors';
import { canEdit, personWords, serverOf, subjectOf, warningsOf } from './model';
import { visible } from './addresses';
import type { Person, SendGroup, SendItem, Warning } from './model';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** Recipients drawn in a row before the rest waits behind their number. */
const SHOWN_PEOPLE = 3;

const FIELD =
  'w-full min-h-11 rounded-md bg-transparent text-base md:text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring-primary';

const WARNING_KEY: Record<Warning['kind'], TranslationKeys> = {
  mismatch: 'com_ui_send_card_warn_mismatch',
  characters: 'com_ui_send_card_warn_characters',
  hidden: 'com_ui_send_card_warn_invisible',
  chosen: 'com_ui_send_card_warn_chosen',
  unnamed_chat: 'com_ui_send_card_warn_unnamed_chat',
  unnamed_person: 'com_ui_send_card_warn_unnamed_person',
};

/** The channel's mark: the connector's own logo, a neutral one where there is none. */
function ChannelMark({ name, label }: { name: string; label: string }) {
  const connector = resolveConnector(useMCPConnectors(), serverOf(name));
  const source = useLogo(connector.logo);
  return (
    <span className="flex size-6 shrink-0 items-center justify-center">
      {typeof source === 'string' ? (
        <img src={source} alt={label} className="size-6 object-contain" />
      ) : (
        <MessageSquare role="img" aria-label={label} className="text-text-secondary size-5" />
      )}
    </span>
  );
}

/** A person as a line says them: the name with the real address beside it, or the address alone. */
const said = ({ name, address }: Person): string =>
  name == null || name === address ? address : `${name} · ${address}`;

function People({ template, people }: { template: TranslationKeys; people: Person[] }) {
  const localize = useLocalize();
  const [all, setAll] = useState(false);
  const rest = people.length - SHOWN_PEOPLE;
  const shown = all || rest <= 0 ? people : people.slice(0, SHOWN_PEOPLE);
  return (
    <span className="block [overflow-wrap:anywhere]">
      {localize(template, { 0: shown.map(said).join(', ') })}
      {!all && rest > 0 && (
        <button
          type="button"
          className="focus-visible:ring-ring-primary ms-1 min-h-11 rounded-md px-2 underline focus-visible:ring-2 focus-visible:outline-none"
          onClick={() => setAll(true)}
        >
          {localize('com_ui_send_card_more', { 0: rest })}
        </button>
      )}
    </span>
  );
}

export interface GroupHeaderProps {
  group: SendGroup;
  locked: boolean;
  onEdit: (item: SendItem, arg: string, value: string) => void;
}

export default function GroupHeader({ group, locked, onEdit }: GroupHeaderProps) {
  const localize = useLocalize();
  const { items, recipients } = group;
  const [first] = items;
  const { message } = first;
  const { cc, bcc, from } = recipients;
  const to = recipients.to.map((person) => personWords(person, localize));
  const toArg = message.fields.to[0];
  const subjectArg = message.fields.subject;
  const subject = items.length === 1 ? subjectOf(first) : undefined;
  const editsTo = !locked && canEdit(first, toArg);
  const names = to.map((person) => person.name ?? person.address).join(', ');
  const aliases = to.map(
    ({ raw, address, alias }) =>
      alias != null && (
        <span key={raw ?? address} className="block">
          {localize('com_ui_send_card_alias', { 0: alias })}
        </span>
      ),
  );
  const warnings = warningsOf(group);

  /** A change of recipient or subject belongs to every message the header stands for. */
  const editAll = (arg: string, value: string) => {
    for (const item of items) {
      onEdit(item, arg, value);
    }
  };
  const field = (arg: string, label: string, value: string, className: string) => (
    <input
      aria-label={label}
      value={value}
      onChange={(event) => editAll(arg, event.target.value)}
      className={cn(FIELD, className)}
    />
  );

  const titleIsField =
    subject != null && subjectArg != null && !locked && canEdit(first, subjectArg);
  let title: React.ReactNode = names === '' ? message.label : names;
  if (titleIsField) {
    title = field(subjectArg, localize('com_ui_message_subject'), subject, 'font-semibold');
  } else if (subject != null) {
    title = subject === '' ? localize('com_ui_message_no_subject') : visible(subject);
  }

  let under: React.ReactNode = null;
  if (editsTo) {
    under = field(
      toArg,
      localize('com_ui_send_card_recipients'),
      String(first.draft?.edits[toArg] ?? first.args[toArg] ?? ''),
      'text-text-primary',
    );
  } else if (subjectArg != null) {
    under = to.length > 0 && <People template="com_ui_send_card_to" people={to} />;
  } else if (to.some((person) => person.name != null)) {
    under = (
      <span className="block [overflow-wrap:anywhere]">
        {to.map((person) => person.address).join(', ')}
        {aliases}
      </span>
    );
  } else if (to.some((person) => person.stranger)) {
    under = (
      <span className="block [overflow-wrap:anywhere]">
        {localize('com_ui_send_card_stranger')}
        {aliases}
      </span>
    );
  } else {
    under = (
      <span className="block">
        {message.label}
        {aliases}
      </span>
    );
  }

  return (
    <div
      className="grid grid-cols-[1.5rem_minmax(0,1fr)] items-start gap-x-2.5 gap-y-1 px-3.5 py-3"
      data-testid="send-header"
    >
      {/* At the top, level with the first line: a line of words, or the field a subject is written in. */}
      <span className={cn('flex items-center', titleIsField ? 'h-11' : 'h-6')}>
        <ChannelMark name={first.name} label={message.label} />
      </span>
      <div className="min-w-0">
        <div className="text-text-primary text-sm leading-5 font-semibold [overflow-wrap:anywhere]">
          {title}
        </div>
        <div className="text-text-secondary text-xs leading-5">
          {under}
          {cc.length > 0 && <People template="com_ui_send_card_cc" people={cc} />}
          {bcc.length > 0 && <People template="com_ui_send_card_bcc" people={bcc} />}
          {from != null && (
            <span className="block [overflow-wrap:anywhere]">
              {localize('com_ui_send_card_from', { 0: from })}
            </span>
          )}
        </div>
      </div>
      {warnings.map((warning, index) => (
        <p
          key={`${warning.kind}-${index}`}
          className="text-text-primary col-span-2 flex items-start gap-1.5 text-xs"
          data-testid="send-warning"
        >
          <TriangleAlert
            aria-hidden="true"
            className="text-status-warning mt-0.5 size-3.5 shrink-0"
          />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {localize(WARNING_KEY[warning.kind], {
              0: 'value' in warning ? warning.value : '',
            })}
            {(warning.kind === 'unnamed_chat' || warning.kind === 'unnamed_person') && (
              <span className="text-text-secondary text-2xs block">{warning.value}</span>
            )}
          </span>
        </p>
      ))}
    </div>
  );
}
