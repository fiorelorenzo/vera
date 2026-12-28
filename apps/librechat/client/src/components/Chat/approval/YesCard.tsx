/**
 * TENANT-ONLY. The card a yes is asked with (docs/develop/decisions.md, "A yes is asked in one plain sentence"): the sentence of
 * what happens and to what, one line of what matters, the details closed with the readable facts first and the call last, and two
 * buttons, the first named after the action. Presentational: the dock above the composer wires it to the paused call.
 */
import GuideHelp from '~/components/Guide/GuideHelp';
import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { TriangleAlert } from 'lucide-react';
import { CardButton, CardFailure, CardFrame } from '@librechat/chat/components';
import type { CardState } from '@librechat/chat/components';
import type { Agents } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import Details from './Details';

export interface YesCardProps {
  /** The id of the call the card asks about. */
  id: string;
  question: Agents.ApprovalQuestion;
  /** The call as the tool receives it, drawn last in the details. */
  call: string;
  state: CardState;
  /** The button pressed, once one was: it carries the loader while the answer is in flight. */
  pressed: 'yes' | 'no' | null;
  /** "2 of 3", where several calls wait. */
  position?: string;
  /** A second model's warning of this payment or deletion. */
  warning?: string;
  /** What the gate says of why this call is asked about, the administrator's words among it. */
  reason?: string;
  /** Opens the details from the start: a question that says nothing of the call without them. */
  detailsOpen?: boolean;
  /** What approving remembers, or why it cannot be remembered. */
  note?: string;
  /** "Do not ask again in this chat", where the policy offers it. */
  always?: { checked: boolean; onChange: (checked: boolean) => void };
  /** Why the answer did not go, under the buttons. */
  failure?: string;
  canApprove?: boolean;
  onYes: () => void;
  onNo: () => void;
}

export default function YesCard({
  id,
  question,
  call,
  state,
  pressed,
  position,
  warning,
  reason,
  detailsOpen = false,
  note,
  always,
  failure,
  canApprove = true,
  onYes,
  onNo,
}: YesCardProps): ReactNode {
  const localize = useLocalize();
  const titleId = useId();
  const lineId = useId();
  const [open, setOpen] = useState(detailsOpen);
  const busy = state === 'working';
  const locked = busy || state === 'expired';

  return (
    <CardFrame
      state={state}
      labelledBy={titleId}
      testId="yes-card"
      askId={id}
      motionKey={open}
      tone="waiting"
      flush
    >
      {/* What can grow scrolls here; the two buttons below stay in sight whatever it holds, above the keyboard included. */}
      <div className="max-h-[min(40dvh,26rem)] overflow-y-auto overscroll-contain">
        <div className="px-4 pt-4">
          {position != null && (
            <p className="text-text-secondary mb-1 text-xs" data-testid="yes-card-position">
              {position}
            </p>
          )}
          {/* The "?" sits in the title's row and takes its height there, so it never reaches the "Details" line under a short question. */}
          <div className="flex items-start gap-2">
            <h3
              id={titleId}
              tabIndex={-1}
              data-question-title=""
              className="focus-visible:ring-ring-primary text-text-primary min-w-0 flex-1 rounded-sm text-base leading-snug font-semibold text-balance [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:outline-none"
            >
              {question.ask}
            </h3>
            <GuideHelp place="approvals" className="-ms-1 -me-3 -mt-2.5" />
          </div>
          {question.line !== '' && (
            <p
              id={lineId}
              className="text-text-secondary mt-1.5 text-sm [overflow-wrap:anywhere]"
              data-testid="yes-card-line"
            >
              {question.line}
            </p>
          )}
          {warning != null && (
            <p
              className="text-text-primary mt-2 flex items-start gap-1.5 text-sm font-medium [overflow-wrap:anywhere]"
              data-testid="yes-card-warning"
              role="status"
            >
              <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              <span>{warning}</span>
            </p>
          )}
          {/* What a yes will be remembered for is read before pressing it, never behind the fold. */}
          {note != null && <p className="text-text-secondary mt-2 text-xs">{note}</p>}
        </div>
        <Details
          open={open}
          onToggle={() => setOpen((current) => !current)}
          testId="yes-card-details"
        >
          {question.facts.length > 0 && (
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3.5 gap-y-1 text-sm">
              {question.facts.map((fact) => (
                <div key={fact.label} className="contents">
                  <dt className="text-text-secondary">{fact.label}</dt>
                  <dd className="text-text-primary [overflow-wrap:anywhere]">{fact.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {reason != null && reason !== '' && (
            <p className="text-text-secondary mt-3 text-xs [overflow-wrap:anywhere]">{reason}</p>
          )}
          <p className="text-text-secondary mt-3 text-xs">{localize('com_ui_yes_card_call')}</p>
          <pre
            className="bg-surface-secondary text-text-secondary mt-1 max-h-40 overflow-auto rounded-md p-2 font-mono text-xs break-words whitespace-pre-wrap"
            data-testid="yes-card-call"
            tabIndex={0}
          >
            {call}
          </pre>
          {always != null && (
            <label className="text-text-primary mt-2 flex min-h-11 items-center gap-2 text-sm">
              <input
                type="checkbox"
                className="size-4"
                checked={always.checked}
                disabled={locked}
                onChange={(event) => always.onChange(event.target.checked)}
              />
              {localize('com_ui_yes_card_always')}
            </label>
          )}
        </Details>
      </div>
      <div
        className="border-border-light flex gap-2 border-t px-3.5 py-3"
        role="group"
        aria-labelledby={titleId}
      >
        {canApprove && (
          <CardButton
            intent="primary"
            className="h-auto min-h-12 min-w-0 flex-1 font-semibold [overflow-wrap:anywhere] whitespace-normal"
            disabled={state === 'expired' || (busy && pressed !== 'yes')}
            loading={busy && pressed === 'yes'}
            aria-describedby={question.line === '' ? undefined : lineId}
            data-question-yes=""
            data-testid="yes-card-yes"
            onClick={onYes}
          >
            {question.yes}
          </CardButton>
        )}
        <CardButton
          intent="secondary"
          className={cn('h-auto min-h-12 px-6', !canApprove && 'flex-1')}
          disabled={state === 'expired' || (busy && pressed !== 'no')}
          loading={busy && pressed === 'no'}
          data-testid="yes-card-no"
          onClick={onNo}
        >
          {localize('com_ui_yes_card_no')}
        </CardButton>
      </div>
      {failure != null && (
        <div className="px-4 pb-3">
          <CardFailure>{failure}</CardFailure>
        </div>
      )}
    </CardFrame>
  );
}
