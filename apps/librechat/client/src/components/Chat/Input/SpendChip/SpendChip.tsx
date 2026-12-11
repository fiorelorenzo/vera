/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * The composer's account and cost chip (LOR-724), beside the model chip (LOR-703): which plan account the next turn spends and how close
 * it is to its limit, and what this conversation has cost, its agents included. The chip is one small control (LOR-755): the plan's windows
 * as concentric rings (weekly outside, 5-hour inside), the tightest window's number beside them only in warning or error, then the
 * conversation's total as an amount alone. The words (every window and how it stands) are in its accessible name, its tooltip and the popover. A tap opens the details: the
 * account and every one of its windows (the Usage area's own bars), and the cost as rows of "chat turns" and "agents", each as money
 * spent (an API key) or what a plan would have cost, plus what a running agent reports so far. A turn on an API key or a shared plan
 * has no account to name, so the chip shows the cost alone; a chat with nothing spent and no plan shows nothing.
 */
import * as Ariakit from '@ariakit/react';
import { useTranslation } from 'react-i18next';
import { Constants } from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import { TooltipAnchor, composerChipClasses } from '@librechat/client';
import {
  SERVICE_NAMES,
  STATES,
  WINDOW_NAMES,
  LimitBar,
} from '~/components/TenantSettings/usage/UsageWindows';
import { percentOf, windowState } from '~/components/TenantSettings/usage/model';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { InlineMark } from '~/components/Loading';
import { cn, formatUsd } from '~/utils';
import useModelChoice, { useModelGroups } from '../ModelChoice/useModelChoice';
import { findChoice } from '../ModelChoice/modelChoice';
import UsageRings from './UsageRings';
import { planServiceOf, ringWindows } from './spendModel';
import type { ConversationSpend } from './spendModel';
import { useConversationSpend, useNextAccount } from './useSpend';

const REASONS: Record<string, TranslationKeys> = {
  'least-used': 'com_ui_spend_reason_least_used',
  pinned: 'com_ui_spend_reason_pinned',
};

/**
 * The popover opens above the whole composer card, not above its chip: the chip sits inside the card, so anchoring there
 * put the details over the message field. Without a card around the chip it anchors to the chip itself.
 */
export function composerRect(chip: HTMLElement | null | undefined): DOMRect | null {
  const anchor = chip?.closest('form') ?? chip;
  return anchor?.getBoundingClientRect() ?? null;
}

/** A row of the cost table: the two columns are what an API key was charged and what a plan would have cost. */
function PartRow({
  label,
  spentUsd,
  planUsd,
  lang,
  testId,
}: {
  label: string;
  spentUsd: number;
  planUsd: number;
  lang: string;
  testId: string;
}) {
  return (
    <tr data-testid={testId}>
      <th
        scope="row"
        className="text-text-primary py-1 pr-2 text-left text-sm font-normal whitespace-nowrap"
      >
        {label}
      </th>
      <td className="text-text-primary py-1 pl-2 text-right text-sm tabular-nums">
        {formatUsd(spentUsd, lang)}
      </td>
      <td className="text-text-primary py-1 pl-2 text-right text-sm tabular-nums">
        {formatUsd(planUsd, lang)}
      </td>
    </tr>
  );
}

function CostTable({ spend, lang }: { spend: ConversationSpend; lang: string }) {
  const localize = useLocalize();
  const { running } = spend;
  return (
    <section aria-labelledby="spend-cost-title" className="flex flex-col gap-1.5">
      <h3 id="spend-cost-title" className="text-text-primary m-0 text-sm font-medium">
        {localize('com_ui_spend_cost_title')}
      </h3>
      <table className="w-full border-collapse" data-testid="spend-table">
        <thead>
          <tr className="border-border-light text-text-secondary border-b text-xs">
            <td className="pb-1" />
            <th scope="col" className="pb-1 pl-2 text-right font-normal whitespace-nowrap">
              {localize('com_ui_spend_col_spent')}
            </th>
            <th scope="col" className="pb-1 pl-2 text-right font-normal whitespace-nowrap">
              {localize('com_ui_spend_col_plan')}
            </th>
          </tr>
        </thead>
        <tbody>
          <PartRow
            testId="spend-turns"
            label={localize('com_ui_spend_row_turns')}
            {...spend.turns}
            lang={lang}
          />
          <PartRow
            testId="spend-agents"
            label={localize('com_ui_spend_row_agents')}
            {...spend.agents}
            lang={lang}
          />
        </tbody>
        <tfoot>
          <tr className="border-border-light border-t" data-testid="spend-total">
            <th scope="row" className="text-text-primary pt-1.5 pr-2 text-left text-sm font-medium">
              {localize('com_ui_spend_total')}
            </th>
            <td
              colSpan={2}
              className="text-text-primary pt-1.5 pl-2 text-right text-sm font-medium tabular-nums"
            >
              {formatUsd(spend.totalUsd, lang)}
            </td>
          </tr>
        </tfoot>
      </table>
      {running.count > 0 && (
        <p className="text-text-secondary m-0 text-xs" data-testid="spend-running">
          {running.usd > 0 || running.unreported === 0
            ? localize('com_ui_spend_running', { amount: formatUsd(running.usd, lang) })
            : localize('com_ui_spend_running_unreported')}
          {running.unreported > 0 && running.usd > 0 && (
            <> {localize('com_ui_spend_running_some_unreported', { count: running.unreported })}</>
          )}
        </p>
      )}
    </section>
  );
}

/**
 * The chip and its details. Mounted once, in the primary composer's action row after the model chip; it asks nothing until the
 * conversation is saved.
 */
export default function SpendChip({
  conversation,
  isSubmitting,
}: {
  conversation: TConversation | null;
  isSubmitting: boolean;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const lang = i18n.language;
  const conversationId = conversation?.conversationId ?? null;
  const saved =
    conversationId != null &&
    conversationId !== Constants.NEW_CONVO &&
    conversationId !== Constants.PENDING_CONVO;
  const { inUse } = useModelChoice(conversation);
  const { choices } = useModelGroups();
  const choice = findChoice(choices, inUse?.ref);
  const service = planServiceOf(choice);
  const { spend, isError: costFailed } = useConversationSpend(
    saved ? conversationId : null,
    isSubmitting,
  );
  const next = useNextAccount(service);
  const popover = Ariakit.usePopoverStore({ placement: 'top-start' });
  const open = Ariakit.useStoreState(popover, 'open');

  const hasCost = spend.totalUsd > 0 || spend.running.count > 0;
  // Nothing to say: no account to name (a key, the shared plan, none read yet or none given: the model chip already says
  // a model needs an account) and nothing spent.
  // Until the account answers, the chip holds its place with the small V rather than popping in.
  const asking = !hasCost && service != null && next.isLoading;
  if (!hasCost && next.account == null && !asking) {
    return null;
  }

  const planName = service != null ? localize(SERVICE_NAMES[service]) : null;
  const windowLabel = (id: string) => {
    const known = WINDOW_NAMES[id];
    return known != null ? localize(known) : id;
  };
  // Every window of the account in words, not only the tightest: the rings are the picture, this is what a screen reader and the tooltip say.
  const windowSummaries = (next.account?.windows ?? [])
    .filter((window) => Number.isFinite(window.utilization))
    .map(
      (window) =>
        `${windowLabel(window.id)}: ${localize('com_ui_usage_used', { percent: percentOf(window.utilization) })}, ${localize(STATES[windowState(window.utilization, next.alerts)].label)}`,
    );
  const accountSummary =
    next.account != null && planName != null
      ? [
          localize('com_ui_spend_account_name', {
            plan: planName,
            account: next.account.accountLabel ?? next.account.accountId ?? '',
          }),
          ...windowSummaries,
        ].join(', ')
      : null;
  const rings = ringWindows(next.account?.windows, next.alerts);
  // A number only when it matters: the tightest window's percentage, in its state's colour, once it is in warning or error.
  const loud = next.tightest != null && next.tightest.state !== 'ok' ? next.tightest : null;
  const costSummary = hasCost
    ? localize('com_ui_spend_chip_cost', { amount: formatUsd(spend.totalUsd, lang) })
    : null;
  const label = [localize('com_ui_spend_title'), accountSummary, costSummary]
    .filter(Boolean)
    .join('. ');
  const reasonKey = next.account != null ? REASONS[next.account.reason] : undefined;

  return (
    <div className="flex max-w-full min-w-0 items-center" data-testid="spend-chip">
      <TooltipAnchor
        description={label}
        disabled={open}
        render={
          <Ariakit.PopoverDisclosure
            store={popover}
            type="button"
            data-testid="spend-chip-button"
            aria-label={label}
            aria-haspopup="dialog"
            className={cn(
              composerChipClasses(),
              'max-w-full min-w-0',
              'focus-visible:ring-ring-primary focus-visible:ring-2 focus-visible:outline-none',
              open && 'bg-surface-hover',
            )}
          />
        }
      >
        {asking ? (
          <InlineMark className="size-3.5" />
        ) : (
          (rings.length > 0 || !hasCost) && <UsageRings windows={rings} />
        )}
        {loud != null && (
          <span
            className={cn('tabular-nums', STATES[loud.state].text)}
            data-testid="spend-chip-percent"
          >
            {loud.percent}%
          </span>
        )}
        {hasCost && (
          <span className="tabular-nums" data-testid="spend-chip-total">
            {formatUsd(spend.totalUsd, lang)}
          </span>
        )}
      </TooltipAnchor>
      <Ariakit.Popover
        store={popover}
        gutter={8}
        portal
        fitViewport
        unmountOnHide
        aria-label={localize('com_ui_spend_title')}
        getAnchorRect={() => composerRect(popover.getState().disclosureElement)}
        className={cn(
          'rounded-theme-menu-panel border-border-medium bg-presentation text-text-primary z-[200] flex w-96 max-w-[calc(100vw-1rem)] flex-col gap-3 overflow-y-auto border p-3 shadow-lg focus:outline-none',
          'max-h-[var(--popover-available-height)]',
          'motion-safe:duration-theme-fast origin-bottom opacity-0 ease-out motion-safe:transition-[opacity,transform]',
          'data-[enter]:scale-100 data-[enter]:opacity-100',
          'scale-95 data-[leave]:scale-95 data-[leave]:opacity-0',
        )}
      >
        {service != null && (
          <section aria-labelledby="spend-account-title" className="flex flex-col gap-1">
            <h3 id="spend-account-title" className="text-text-primary m-0 text-sm font-medium">
              {localize('com_ui_spend_account_title')}
            </h3>
            {next.account != null ? (
              <>
                <p className="text-text-primary m-0 text-sm" data-testid="spend-account">
                  {localize('com_ui_spend_account_name', {
                    plan: planName ?? '',
                    account: next.account.accountLabel ?? next.account.accountId ?? '',
                  })}
                </p>
                {reasonKey != null && (
                  <p className="text-text-secondary m-0 text-xs">{localize(reasonKey)}</p>
                )}
                {next.account.windows.length > 0 ? (
                  <ul className="divide-border-light m-0 flex list-none flex-col divide-y p-0">
                    {next.account.windows.map((window) => (
                      <LimitBar
                        key={window.id}
                        limit={{
                          id: window.id,
                          usedFraction: window.utilization,
                          resetsAt: window.resetsAt,
                        }}
                        alerts={next.alerts}
                        lang={lang}
                        now={Date.now()}
                      />
                    ))}
                  </ul>
                ) : (
                  <p className="text-text-secondary m-0 text-xs">
                    {localize('com_ui_usage_no_limit')}
                  </p>
                )}
              </>
            ) : (
              <p className="text-text-secondary m-0 text-xs" data-testid="spend-account-none">
                {localize(
                  next.none ? 'com_ui_spend_account_none' : 'com_ui_spend_account_unknown',
                  {
                    plan: planName ?? '',
                  },
                )}
              </p>
            )}
          </section>
        )}
        {hasCost ? (
          <CostTable spend={spend} lang={lang} />
        ) : (
          <p className="text-text-secondary m-0 text-xs">
            {localize(costFailed ? 'com_ui_spend_error' : 'com_ui_spend_none')}
          </p>
        )}
      </Ariakit.Popover>
    </div>
  );
}
