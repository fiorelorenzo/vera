import { Link } from 'react-router-dom';
import { PencilLine, Reply } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { StatusBadge } from '@librechat/client';
import type { StatusTone } from '@librechat/client';
import { LOOK } from '~/components/Status/vocabulary';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { factLines, summarize, toolTitle } from './summary';
import type { LedgerRow, LedgerState } from './types';
import { formatWhen } from '~/utils';
import { useRecoilValue } from 'recoil';
import store from '~/store';

/**
 * A decision as colour, icon and one word (2026-12-01, the status icon row): approved a circled check, rejected a circled x, pending a clock. Each of the five
 * has a colour and an icon of its own, so no two read alike: approved green, edited blue with a pencil, rejected red, answered grey with a reply, pending
 * amber because a person has to decide. The filter above the table draws the same icon and says the same word.
 */
export const STATE_LOOK: Record<LedgerState, { tone: StatusTone; icon: LucideIcon }> = {
  approved: LOOK.done,
  edited: { tone: 'info', icon: PencilLine },
  rejected: LOOK.rejected,
  answered: { tone: 'neutral', icon: Reply },
  pending: { tone: 'warning', icon: LOOK.waiting.icon },
};

/** The one word of each state: the chip says it, and so does the filter. */
export const STATE_LABEL_KEY: Record<LedgerState, TranslationKeys> = {
  approved: 'com_ledger_state_approved',
  edited: 'com_ledger_state_edited',
  rejected: 'com_ledger_state_rejected',
  answered: 'com_ledger_state_answered',
  pending: 'com_ledger_state_pending',
};

export function DecisionChip({ state }: { state: LedgerState }) {
  const localize = useLocalize();
  return (
    <StatusBadge
      data-testid="ledger-decision"
      data-state={state}
      {...STATE_LOOK[state]}
      label={localize(STATE_LABEL_KEY[state])}
    />
  );
}

function ToolName({ row }: { row: LedgerRow }) {
  const localize = useLocalize();
  if (row.question != null) {
    return (
      <>
        <span className="text-text-primary block text-sm font-semibold">
          {localize('com_ui_question_voice')}
        </span>
        {row.question.card ? (
          <span className="text-text-secondary block text-xs break-all">{row.question.card}</span>
        ) : null}
      </>
    );
  }
  return (
    <>
      <span className="text-text-primary block text-sm font-semibold break-words">
        {toolTitle(row.tool)}
      </span>
      {row.server ? (
        <span className="text-text-secondary block text-xs break-all">{row.server}</span>
      ) : null}
    </>
  );
}

function Summary({ row }: { row: LedgerRow }) {
  const localize = useLocalize();
  if (row.question != null) {
    return (
      <>
        <span className="text-text-primary block text-sm font-semibold break-words">
          {row.question.title}
        </span>
        <span className="text-text-secondary block text-xs break-words">
          {row.question.answer != null
            ? localize('com_ui_row_done', { 0: row.question.answer })
            : localize('com_ledger_summary_question')}
        </span>
      </>
    );
  }
  const { main, note } = summarize(row);
  /** The sentence the person was asked says the facts itself. */
  const facts = row.asked == null ? factLines(row.summary) : [];
  const led = row.asked != null || facts.length > 0;
  return (
    <>
      {row.asked != null ? (
        <span data-testid="ledger-asked" className="text-text-primary block text-sm break-words">
          {row.asked.ask}
        </span>
      ) : null}
      {facts.length > 0 ? (
        <span data-testid="ledger-facts" className="text-text-primary block text-sm break-words">
          {facts.map((line) => localize(line.key, line.values)).join(' · ')}
        </span>
      ) : null}
      <span
        className={
          led
            ? 'text-text-secondary block text-xs'
            : 'text-text-primary block text-sm font-semibold'
        }
      >
        {localize(main)}
      </span>
      {note ? (
        <span className="text-text-secondary mt-0.5 line-clamp-2 block text-xs break-words">
          {localize(note.key, note.values)}
        </span>
      ) : null}
    </>
  );
}

function Who({ row }: { row: LedgerRow }) {
  const localize = useLocalize();
  return (
    <>
      <span className="text-text-primary block text-sm break-words">
        {row.who.name ?? localize('com_ledger_who_unknown')}
      </span>
      {row.voice ? (
        <span className="text-text-secondary block text-xs break-words">
          {localize('com_ledger_voice', { name: row.voice })}
        </span>
      ) : null}
    </>
  );
}

/** A row opens its conversation when the viewer decided it and it still exists. */
function OpenConversation({
  row,
  when,
  compact = false,
}: {
  row: LedgerRow;
  when: string;
  /** In the table's narrow last column a dash stands for the sentence, which stays for a reader. */
  compact?: boolean;
}) {
  const localize = useLocalize();
  if (row.question != null) {
    return null;
  }
  if (row.conversation == null) {
    return compact ? (
      <>
        <span aria-hidden="true" className="text-text-secondary">
          —
        </span>
        <span className="sr-only">{localize('com_ledger_conversation_restricted')}</span>
      </>
    ) : (
      <span className="text-text-secondary text-xs">
        {localize('com_ledger_conversation_restricted')}
      </span>
    );
  }
  if (!row.conversation.exists) {
    return (
      <span className="text-text-secondary text-xs">
        {localize('com_ledger_conversation_deleted')}
      </span>
    );
  }
  return (
    <Link
      to={`/c/${row.conversation.id}`}
      data-testid="ledger-open"
      aria-label={localize('com_ledger_open_aria', { tool: row.tool, when })}
      className="text-text-primary hover:text-text-secondary focus-visible:ring-text-primary rounded-sm text-sm font-medium underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
    >
      {localize('com_ledger_open')}
    </Link>
  );
}

const HEAD = 'px-4 py-3 text-xs font-semibold text-text-secondary';
const CELL = 'border-l border-border-light px-4 py-2 align-middle';

/** From 760px: a gridded table, rows near 68px, a stronger rule under the header. */
export function LedgerTable({ rows }: { rows: LedgerRow[] }) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  return (
    <div
      role="region"
      tabIndex={0}
      aria-label={localize('com_ledger_title')}
      className="border-border-medium focus-visible:ring-text-primary mt-5 hidden overflow-x-auto rounded-sm border focus-visible:ring-2 focus-visible:outline-none min-[760px]:block"
    >
      <table className="w-full border-collapse text-left" data-testid="ledger-table">
        <caption className="sr-only">{localize('com_ledger_title')}</caption>
        <thead>
          <tr className="border-border-heavy bg-surface-secondary border-b-2">
            <th scope="col" className={`${HEAD} text-right`}>
              {localize('com_ledger_col_when')}
            </th>
            <th scope="col" className={`${HEAD} border-border-light border-l`}>
              {localize('com_ledger_col_tool')}
            </th>
            <th scope="col" className={`${HEAD} border-border-light border-l`}>
              {localize('com_ledger_col_summary')}
            </th>
            <th scope="col" className={`${HEAD} border-border-light border-l`}>
              {localize('com_ledger_col_decision')}
            </th>
            <th scope="col" className={`${HEAD} border-border-light border-l`}>
              {localize('com_ledger_col_who')}
            </th>
            <th scope="col" className={`${HEAD} border-border-light border-l`}>
              <span className="sr-only">{localize('com_ledger_col_conversation')}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const when = formatWhen(row.decidedAt, lang);
            return (
              <tr
                key={row.id}
                data-testid="ledger-row"
                className="border-border-light bg-presentation even:bg-surface-secondary h-[68px] border-b last:border-b-0"
              >
                <td className="px-4 py-2 text-right align-middle tabular-nums">
                  <time dateTime={row.decidedAt} className="text-text-primary text-sm">
                    {when}
                  </time>
                </td>
                <td className={`${CELL} min-w-[11rem]`}>
                  <ToolName row={row} />
                </td>
                <td className={`${CELL} max-w-[26rem] min-w-[14rem]`}>
                  <Summary row={row} />
                </td>
                <td className={`${CELL} whitespace-nowrap`}>
                  <DecisionChip state={row.state} />
                </td>
                <td className={`${CELL} min-w-[9rem]`}>
                  <Who row={row} />
                </td>
                <td className={`${CELL} min-w-[5.5rem]`}>
                  <OpenConversation row={row} when={when} compact />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Below 760px: one card per decision. */
export function LedgerCards({ rows }: { rows: LedgerRow[] }) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  return (
    <ul className="mt-5 flex flex-col gap-3 min-[760px]:hidden" data-testid="ledger-cards">
      {rows.map((row) => {
        const when = formatWhen(row.decidedAt, lang);
        return (
          <li
            key={row.id}
            data-testid="ledger-card"
            className="border-border-medium bg-surface-primary rounded-xl border p-4"
          >
            <div className="flex items-start justify-between gap-3">
              <time dateTime={row.decidedAt} className="text-text-secondary text-sm tabular-nums">
                {when}
              </time>
              <DecisionChip state={row.state} />
            </div>
            <div className="mt-2">
              <ToolName row={row} />
            </div>
            <div className="mt-2">
              <Summary row={row} />
            </div>
            <div className="text-text-secondary mt-3 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
              <span className="text-text-primary">
                {row.who.name ?? localize('com_ledger_who_unknown')}
              </span>
              {row.voice ? (
                <span>· {localize('com_ledger_voice', { name: row.voice })}</span>
              ) : null}
              {row.question == null && (
                <>
                  <span aria-hidden="true">·</span>
                  <OpenConversation row={row} when={when} />
                </>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
