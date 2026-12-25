import { Fragment, useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as Ariakit from '@ariakit/react';
import { CircleAlert, RotateCcw } from 'lucide-react';
import { Constants } from 'librechat-data-provider';
import { Spinner, TooltipAnchor, composerChipClasses } from '@librechat/client';
import type { TConversation } from 'librechat-data-provider';
import type { SetterOrUpdater } from 'recoil';
import {
  LimitBar,
  SERVICE_NAMES,
  STATES,
  WINDOW_NAMES,
} from '~/components/TenantSettings/usage/UsageWindows';
import { percentOf, windowState } from '~/components/TenantSettings/usage/model';
import { useUsageWindows } from '~/components/TenantSettings/usage/useUsage';
import { useSetConversationModelOverrideMutation } from '~/data-provider';
import { planServiceOf, ringWindows } from '../SpendChip/spendModel';
import { useNextAccount } from '../SpendChip/useSpend';
import UsageRings from '../SpendChip/UsageRings';
import { InlineMark } from '~/components/Loading';
import {
  ModelAlsoOn,
  ModelGroupHeadingContent,
  ModelRowContent,
  ProviderGlyph,
  groupHeadingClasses,
  rowClasses,
} from './ModelChoiceParts';
import useModelChoice from './useModelChoice';
import { shortModelName } from './modelChoice';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const SOURCE_KEYS = {
  conversation: 'com_ui_model_override_in_use_conversation',
  project: 'com_ui_model_override_in_use_project',
  voice: 'com_ui_model_override_in_use_voice',
} as const;

const REASONS: Record<string, TranslationKeys> = {
  'least-used': 'com_ui_spend_reason_least_used',
  pinned: 'com_ui_spend_reason_pinned',
};

type RouteError = { response?: { status?: number; data?: { error?: string } } };

const isRefusal = (error: unknown): boolean => {
  const response = (error as RouteError | null)?.response;
  return response?.status === 403 || response?.data?.error === 'model_not_allowed';
};

/**
 * TENANT-ONLY. The composer's model chip: the model this conversation runs on, and a list to pick another
 * from, grouped by account, plan or key (a bottom sheet under 768px). A saved conversation writes through its route; a new one keeps
 * the choice in its client state and the first submit carries it. Hidden when the person may pick only the voice's own.
 */
export default function ModelChip({
  conversation,
  setConversation,
  disabled,
}: {
  conversation: TConversation | null;
  setConversation: SetterOrUpdater<TConversation | null>;
  disabled: boolean;
}) {
  const localize = useLocalize();
  const { available, groups, inUse, needsPlan, hasOverride, fallback, selectedRef, current } =
    useModelChoice(conversation);
  const setOverride = useSetConversationModelOverrideMutation();
  const { i18n } = useTranslation();
  const lang = i18n?.language ?? 'en';
  /* The plan the next turn spends, and every account's windows for the list's headings. */
  const service = planServiceOf(current);
  const next = useNextAccount(service);
  const { data: usage } = useUsageWindows('own');
  const [problem, setProblem] = useState<'refused' | 'error' | null>(null);
  const menuStore = Ariakit.useMenuStore({ focusLoop: true, placement: 'top-end' });
  const isOpen = menuStore.useState('open');
  const saving = setOverride.isLoading;

  const conversationId = conversation?.conversationId ?? null;

  const choose = useCallback(
    (ref: string | null) => {
      setProblem(null);
      if (conversationId == null || conversationId === Constants.NEW_CONVO) {
        setConversation((current) =>
          current == null ? current : { ...current, modelOverride: ref },
        );
        return;
      }
      setOverride.mutate(
        { conversationId, modelOverride: ref },
        {
          onSuccess: (result) => {
            setConversation((current) => {
              return current?.conversationId === result.conversationId
                ? { ...current, modelOverride: result.modelOverride }
                : current;
            });
          },
          onError: (error) => setProblem(isRefusal(error) ? 'refused' : 'error'),
        },
      );
    },
    [conversationId, setConversation, setOverride],
  );

  if (!available || inUse == null) {
    return null;
  }

  const rings = ringWindows(next.account?.windows, next.alerts);
  /* A number only when it matters: the tightest window's percentage, once it is in warning or error. */
  const loud = next.tightest != null && next.tightest.state !== 'ok' ? next.tightest : null;
  const windowName = (id: string) => (WINDOW_NAMES[id] != null ? localize(WINDOW_NAMES[id]) : id);
  /* Every window of the account in words: the rings are the picture, this is what a screen reader and the tooltip say. */
  const accountSummary =
    next.account != null && service != null
      ? [
          localize('com_ui_spend_account_name', {
            plan: localize(SERVICE_NAMES[service]),
            account: next.account.accountLabel ?? next.account.accountId ?? '',
          }),
          ...next.account.windows
            .filter((window) => Number.isFinite(window.utilization))
            .map(
              (window) =>
                `${windowName(window.id)}: ${localize('com_ui_usage_used', { percent: percentOf(window.utilization) })}, ${localize(STATES[windowState(window.utilization, next.alerts)].label)}`,
            ),
        ].join(', ')
      : null;
  const chipName =
    inUse.account != null
      ? localize('com_ui_model_override_chip_account', { 0: inUse.label, 1: inUse.account })
      : localize('com_ui_model_override_chip', { 0: inUse.label });
  const title =
    inUse.account != null
      ? localize('com_ui_model_override_title_account', { 0: inUse.account })
      : localize('com_ui_model_override_title');

  /* The windows of one account of the list: the next turn's account from its own answer, the others from the usage reading. */
  const limitsOf = (accountId: string | undefined) => {
    if (accountId == null) {
      return [];
    }
    if (next.account?.accountId === accountId) {
      return next.account.windows.map((window) => ({
        id: window.id,
        usedFraction: window.utilization,
        resetsAt: window.resetsAt,
      }));
    }
    return usage?.readings.find((reading) => reading.accountId === accountId)?.limits ?? [];
  };

  let clearHint: string | undefined;
  if (!hasOverride) {
    clearHint = localize('com_ui_model_override_nothing_to_clear');
  } else if (fallback != null) {
    clearHint = localize(
      fallback.source === 'project'
        ? 'com_ui_model_override_use_voice_project'
        : 'com_ui_model_override_use_voice_voice',
      { 0: fallback.label },
    );
  }

  return (
    <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2" data-testid="model-chip">
      <Ariakit.MenuProvider store={menuStore}>
        <TooltipAnchor
          description={[title, inUse.label, accountSummary].filter(Boolean).join('. ')}
          disabled={isOpen}
          render={
            <Ariakit.MenuButton
              disabled={disabled || saving}
              data-testid="model-chip-button"
              aria-label={[chipName, accountSummary].filter(Boolean).join('. ')}
              aria-busy={saving}
              className={cn(
                composerChipClasses(),
                'max-w-full min-w-0 group-data-[compact]/composer:min-w-9',
                'focus-visible:ring-ring-primary focus-visible:ring-2 focus-visible:outline-none',
                isOpen && 'bg-surface-hover',
                (disabled || saving) && 'cursor-not-allowed opacity-50',
              )}
            />
          }
        >
          {saving && <Spinner className="size-3.5 shrink-0" aria-hidden="true" />}
          {!saving && needsPlan != null && (
            <CircleAlert className="text-status-warning size-3.5 shrink-0" aria-hidden="true" />
          )}
          {!saving && needsPlan == null && <ProviderGlyph className="size-3.5" choice={current} />}
          {/* Gives way to the logo alone when the row is short (`useComposerFit`), never cut to fit. */}
          <span className="max-w-[12rem] min-w-0 truncate group-data-[compact]/composer:sr-only">
            {shortModelName(inUse.label)}
          </span>
          {service != null && next.isLoading && <InlineMark className="size-3.5" />}
          {rings.length > 0 && <UsageRings windows={rings} />}
          {loud != null && (
            <span
              className={cn('tabular-nums max-[389px]:hidden', STATES[loud.state].text)}
              data-testid="spend-chip-percent"
            >
              {loud.percent}%
            </span>
          )}
          {needsPlan != null && (
            <span className="sr-only">{localize('com_ui_model_choice_needs_account_short')}</span>
          )}
        </TooltipAnchor>
        <Ariakit.Menu
          aria-label={localize('com_ui_model_override_title')}
          portal={true}
          gutter={8}
          unmountOnHide={true}
          backdrop={<div className="bg-surface-overlay/50 z-[139] md:hidden" />}
          wrapperProps={{
            className:
              'max-md:!fixed max-md:!w-full max-md:!inset-x-0 max-md:!bottom-0 max-md:!left-0 max-md:!top-auto max-md:![transform:none]',
          }}
          className={cn(
            'rounded-theme-menu-panel z-50 flex max-w-[min(320px,calc(100vw-2rem))] min-w-[280px] flex-col outline-none max-md:z-[140]',
            'border-border-light bg-presentation max-h-[var(--popover-available-height)] overflow-y-auto border p-1.5 shadow-lg',
            'max-md:max-h-[70dvh] max-md:w-full max-md:max-w-none max-md:rounded-b-none max-md:p-3',
            'motion-safe:duration-theme-fast origin-bottom opacity-0 ease-out motion-safe:transition',
            'data-[enter]:scale-100 data-[enter]:opacity-100',
            'scale-95 data-[leave]:scale-95 data-[leave]:opacity-0',
          )}
        >
          <div role="presentation" className="flex flex-col px-2.5 pt-1.5 pb-1">
            <span className="text-text-primary text-sm font-medium">
              {localize('com_ui_model_override_title')}
            </span>
            <span className="text-text-secondary text-xs" data-testid="model-chip-source">
              {localize(SOURCE_KEYS[inUse.source])}
            </span>
          </div>
          {needsPlan != null && (
            <p
              role="presentation"
              data-testid="model-chip-needs-plan"
              className="border-status-warning-border bg-status-warning-subtle text-text-primary mx-2.5 mb-1.5 rounded-lg border px-2.5 py-2 text-xs"
            >
              {localize('com_ui_model_choice_needs_account', {
                plan: localize(
                  needsPlan === 'codex'
                    ? 'com_tenant_settings_models_service_codex'
                    : 'com_tenant_settings_models_service_claude',
                ),
              })}
            </p>
          )}
          {groups.map((group) => (
            <Ariakit.MenuGroup key={group.id} className="flex flex-col">
              <Ariakit.MenuGroupLabel className={groupHeadingClasses}>
                <ModelGroupHeadingContent group={group} />
              </Ariakit.MenuGroupLabel>
              {limitsOf(group.accountId).length > 0 && (
                <div role="presentation" className="px-2.5 pb-1 pl-9.5">
                  {next.account?.accountId === group.accountId &&
                    REASONS[next.account?.reason ?? ''] != null && (
                      <p className="text-text-secondary text-xs">
                        {localize(REASONS[next.account?.reason ?? ''])}
                      </p>
                    )}
                  <ul className="m-0 flex list-none flex-col p-0" data-testid="model-chip-windows">
                    {limitsOf(group.accountId).map((limit) => (
                      <LimitBar
                        key={limit.id}
                        limit={limit}
                        alerts={next.alerts}
                        lang={lang}
                        now={Date.now()}
                        compact
                      />
                    ))}
                  </ul>
                </div>
              )}
              {group.models.map((model) => {
                const selected = model.ref === selectedRef;
                return (
                  <Fragment key={model.ref}>
                    <Ariakit.MenuItemRadio
                      name="modelOverride"
                      value={model.ref}
                      checked={selected}
                      hideOnClick={true}
                      onChange={() => choose(model.ref)}
                      className={rowClasses(selected)}
                    >
                      <ModelRowContent
                        model={model}
                        selected={selected}
                        selectedLabel={localize('com_ui_model_override_selected')}
                      />
                    </Ariakit.MenuItemRadio>
                    {selected && <ModelAlsoOn model={model} />}
                  </Fragment>
                );
              })}
            </Ariakit.MenuGroup>
          ))}
          <Ariakit.MenuSeparator className="border-border-light my-1.5 border-t" />
          <Ariakit.MenuItem
            disabled={!hasOverride}
            accessibleWhenDisabled={true}
            hideOnClick={true}
            onClick={() => choose(null)}
            className={cn(
              rowClasses(false),
              'aria-disabled:cursor-default aria-disabled:opacity-60',
            )}
          >
            <RotateCcw className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 text-left">
              <span className="text-text-primary block text-sm font-medium">
                {localize('com_ui_model_override_use_voice')}
              </span>
              {clearHint != null && (
                <span className="text-text-secondary block text-xs">{clearHint}</span>
              )}
            </span>
          </Ariakit.MenuItem>
        </Ariakit.Menu>
      </Ariakit.MenuProvider>
      {saving && (
        <span className="sr-only" role="status">
          {localize('com_ui_model_override_saving')}
        </span>
      )}
      {problem != null && (
        <p
          role="alert"
          data-testid="model-chip-problem"
          className="text-status-error inline-flex items-center gap-1.5 text-xs font-medium"
        >
          <CircleAlert className="size-4 shrink-0" aria-hidden="true" />
          {localize(
            problem === 'refused' ? 'com_ui_model_override_refused' : 'com_ui_model_override_error',
          )}
        </p>
      )}
    </div>
  );
}
