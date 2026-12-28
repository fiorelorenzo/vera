import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { CircleCheck, CirclePause, EyeOff, RefreshCw, Sparkles, TriangleAlert } from 'lucide-react';
import { Button, ProviderIcon, StatusBadge } from '@librechat/client';
import { resolveProviderId } from 'librechat-data-provider';
import { LOOK } from '~/components/Status/vocabulary';
import type { Look } from '~/components/Status/vocabulary';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn, formatAgo } from '~/utils';
import { ChoiceList } from '../Choices';
import type { Staged } from '../ops';
import type { ModelCatalog, ModelCatalogUse, Path, ModelJob } from '../types';
import { Callout, ENTER } from '../ui';
import { problemText, useCatalogAction, useRefreshModels } from '../useTenantSettings';
import { removalEdits, heldByLists, providerModels, readCodeKey, withEnabled } from './catalogOps';
import type { RowState } from './catalogOps';
import { Cell, Grid, GridRow } from './Grid';
import { ModelPicker } from './ModelPicker';
import { SERVICE_NAME, SERVICE_USE, isCandidate, serviceCandidates } from './services';
import { modelGroups, providersOf } from './ops';
import { MODEL_FILTERS, defaultsOf, filterCounts, matchesFilter, modelRows, slotsOf } from './pool';
import type { ModelFilter, ModelRow, Slot } from './pool';

type Config = Record<string, any>;

const TEXT_BUTTON =
  'min-h-11 px-2 text-sm font-medium underline underline-offset-2 hover:bg-transparent';

const FILTER_NAME: Record<ModelFilter, TranslationKeys> = {
  all: 'com_tenant_settings_pool_filter_all',
  offered: 'com_tenant_settings_pool_filter_offered',
  new: 'com_tenant_settings_pool_filter_new',
  off: 'com_tenant_settings_pool_filter_off',
  hidden: 'com_tenant_settings_pool_filter_hidden',
};

const STATE_CHIP: Partial<Record<RowState, { look: Look; text: TranslationKeys }>> = {
  enabled: { look: LOOK.done, text: 'com_tenant_settings_pool_state_offered' },
  staged_on: {
    look: { tone: 'info', icon: CircleCheck },
    text: 'com_tenant_settings_models_catalog_staged_on',
  },
  staged_off: {
    look: { tone: 'neutral', icon: CirclePause },
    text: 'com_tenant_settings_models_catalog_staged_off',
  },
  new: {
    look: { tone: 'info', icon: Sparkles },
    text: 'com_tenant_settings_models_catalog_badge_new',
  },
  available: {
    look: { tone: 'neutral', icon: CirclePause },
    text: 'com_tenant_settings_pool_state_off',
  },
};

const ROUTING_WORDS = {
  chat: 'com_tenant_settings_models_use_chat',
  memoryAgent: 'com_tenant_settings_models_use_memory',
  browserAgent: 'com_tenant_settings_models_use_browser',
  readingAgent: 'com_tenant_settings_models_use_reading',
  desktopAgent: 'com_tenant_settings_models_use_desktop',
  schedules: 'com_tenant_settings_models_use_schedules',
} as const satisfies Record<string, TranslationKeys>;

/** What a catalog's list of uses reads as ("Vera, the titles"): the voices by name, the rest by what they are for. */
export function useUseWords(): (uses: ModelCatalogUse[]) => string {
  const t = useLocalize();
  return (uses) =>
    uses
      .map((use) => {
        if (use.kind === 'voice') return use.label;
        if (use.kind === 'service') return t(SERVICE_USE[use.id]);
        return t(ROUTING_WORDS[use.name] ?? 'com_tenant_settings_models_use_chat');
      })
      .join(', ');
}

type Edit = (path: Path, value: unknown) => void;

/** The panel of an offered model: what it is the default for, and turning it off. */
function OfferedPanel({
  row,
  slots,
  config,
  staged,
  canWrite,
  canManage,
  onChange,
}: {
  row: ModelRow;
  slots: Slot[];
  config: Config;
  staged: Staged;
  canWrite: boolean;
  canManage: boolean;
  onChange: Edit;
}) {
  const t = useLocalize();
  const groups = modelGroups(providersOf(config));
  const mine = defaultsOf(slots, row.ref);
  /** A default of Vera's moves to another model by itself, so only a chosen one keeps a model on. */
  const chosen = mine.filter((slot) => slot.chosen);
  const providers = providersOf(config);
  const stageable = row.providerIndex >= 0;
  const enabledCount = stageable
    ? providerModels(config, staged, row.providerIndex, providers[row.providerIndex]).length
    : 0;
  const held = heldByLists(config, staged, row.providerId, row.id);
  const removable =
    canWrite && stageable && chosen.length === 0 && enabledCount > 1 && (!held || canManage);
  let why: string | null = null;
  if (!removable) {
    if (chosen.length > 0)
      why = t('com_tenant_settings_pool_off_used', {
        names: chosen.map((s) => s.label).join(', '),
      });
    else if (enabledCount <= 1) why = t('com_tenant_settings_models_row_last');
    else if (held && !canManage) why = t('com_tenant_settings_models_roles_denied');
  }
  const slotGroupId = useId();
  const stageSlot = (slot: Slot, ref: string) => onChange(slot.path, ref);
  /** Research needs a provider with a web search of its own, so some models cannot be its default. */
  const canTake = (slot: Slot) =>
    slot.serviceId === undefined || isCandidate(slot.serviceId, groups, row.ref);
  return (
    <div className={cn('flex flex-col gap-3', ENTER)}>
      <div role="group" aria-labelledby={slotGroupId}>
        <p id={slotGroupId} className="text-sm font-medium">
          {t('com_tenant_settings_pool_default_legend')}
        </p>
        <p className="text-text-secondary mt-0.5 text-xs">
          {t('com_tenant_settings_pool_default_help')}
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          {slots.map((slot) => {
            const on = slot.ref === row.ref;
            return (
              <button
                key={slot.id}
                type="button"
                aria-pressed={on}
                disabled={!canWrite || (on && slot.chosen) || !canTake(slot)}
                onClick={() => stageSlot(slot, row.ref)}
                className={cn(
                  'inline-flex min-h-11 items-center rounded-full border px-3 py-1 text-sm',
                  'motion-safe:transition-colors motion-safe:duration-150',
                  'border-border-light hover:bg-surface-hover disabled:cursor-not-allowed',
                  on
                    ? 'border-text-primary bg-surface-tertiary font-medium'
                    : 'disabled:opacity-60',
                )}
              >
                {slot.label}
              </button>
            );
          })}
        </div>
        {slots.some((slot) => !canTake(slot)) ? (
          <p className="text-text-secondary mt-1 text-xs">
            {t('com_tenant_settings_services_research_only')}
          </p>
        ) : null}
      </div>

      {row.retired && mine.length > 0 ? (
        <div className="flex flex-col gap-2">
          {mine.map((slot) => (
            <div key={slot.id}>
              <p id={`${slotGroupId}-${slot.id}`} className="mb-1 text-sm font-medium">
                {t('com_tenant_settings_pool_choose_another', { name: slot.label })}
              </p>
              <ModelPicker
                config={config}
                label={slot.label}
                labelledBy={`${slotGroupId}-${slot.id}`}
                value={slot.ref}
                disabled={!canWrite}
                groups={slot.serviceId ? serviceCandidates(slot.serviceId, groups) : undefined}
                onChange={(next) => stageSlot(slot, next)}
              />
            </div>
          ))}
        </div>
      ) : null}

      <div className="border-border-light flex flex-wrap items-center gap-2 border-t pt-3">
        <Button
          type="button"
          variant="outline"
          className="border-status-error text-status-error min-h-11"
          disabled={!removable}
          aria-label={t('com_tenant_settings_models_catalog_remove_label', { name: row.label })}
          onClick={() => {
            for (const edit of removalEdits(
              config,
              staged,
              row.providerIndex,
              row.providerId,
              row.id,
              providers[row.providerIndex],
            )) {
              onChange(edit.path, edit.value);
            }
          }}
        >
          {t('com_tenant_settings_pool_turn_off')}
        </Button>
        {why ? <p className="text-text-secondary text-xs">{why}</p> : null}
      </div>
    </div>
  );
}

/** One model of the provider, said once: what it is, whether it is offered, what it starts, and what to do next. */
function ModelLine({
  row,
  slots,
  config,
  staged,
  canWrite,
  canManage,
  busy,
  onChange,
  onAction,
}: {
  row: ModelRow;
  slots: Slot[];
  config: Config;
  staged: Staged;
  canWrite: boolean;
  canManage: boolean;
  busy: boolean;
  onChange: Edit;
  onAction: (action: 'hide' | 'show' | 'seen', row: ModelRow) => void;
}) {
  const t = useLocalize();
  const [open, setOpen] = useState(false);
  const panel = useId();
  const offered =
    row.state === 'enabled' || row.state === 'staged_on' || row.state === 'staged_off';
  const off = row.state === 'new' || row.state === 'available';
  const chip = STATE_CHIP[row.state];
  const mine = defaultsOf(slots, row.ref);
  const stageable = row.providerIndex >= 0;
  const providers = providersOf(config);
  const current = stageable
    ? providerModels(config, staged, row.providerIndex, providers[row.providerIndex])
    : [];

  let panelNode: ReactNode = null;
  if (open && offered) {
    panelNode = (
      <OfferedPanel
        row={row}
        slots={slots}
        config={config}
        staged={staged}
        canWrite={canWrite}
        canManage={canManage}
        onChange={onChange}
      />
    );
  } else if (open && off) {
    panelNode = (
      <div className={cn('flex flex-wrap gap-1', ENTER)}>
        <Button
          type="button"
          variant="ghost"
          className={TEXT_BUTTON}
          disabled={busy || !canWrite}
          aria-label={t('com_tenant_settings_models_catalog_hide_label', { name: row.label })}
          onClick={() => onAction('hide', row)}
        >
          {t('com_tenant_settings_models_catalog_hide')}
        </Button>
        {row.state === 'new' ? (
          <Button
            type="button"
            variant="ghost"
            className={TEXT_BUTTON}
            disabled={busy || !canWrite}
            aria-label={t('com_tenant_settings_models_catalog_seen_label', { name: row.label })}
            onClick={() => onAction('seen', row)}
          >
            {t('com_tenant_settings_models_catalog_seen')}
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <GridRow
      columns="models"
      testId={`model-${row.ref}`}
      state={row.retired ? 'retired' : row.state}
      panelId={panel}
      panel={panelNode}
    >
      <Cell>
        <div className="flex min-w-0 items-start gap-3">
          <ProviderIcon
            provider={resolveProviderId(row.providerId)}
            size={20}
            className="mt-0.5 shrink-0"
          />
          <div className="min-w-0">
            {/* The model's name, always: its raw id is the tooltip, not a second line beside it. */}
            <p className="text-text-primary text-sm font-semibold break-words" title={row.id}>
              {row.label}
            </p>
            <p className="text-text-secondary truncate text-xs" title={row.providerLabel}>
              {row.providerLabel}
            </p>
          </div>
        </div>
      </Cell>
      <Cell label={t('com_tenant_settings_pool_col_state')}>
        <div className="flex flex-wrap items-center gap-1.5">
          {chip ? <StatusBadge {...chip.look} label={t(chip.text)} /> : null}
          {row.retired ? (
            <StatusBadge
              {...LOOK.attention}
              label={t('com_tenant_settings_models_catalog_badge_retired')}
            />
          ) : null}
        </div>
        {row.retired ? (
          <p className="mt-1 flex items-start gap-1.5 text-xs font-medium">
            <TriangleAlert
              aria-hidden="true"
              className="text-status-warning mt-0.5 h-3.5 w-3.5 shrink-0"
            />
            <span>
              {mine.length > 0
                ? t('com_tenant_settings_pool_retired_used', {
                    names: mine.map((s) => s.label).join(', '),
                  })
                : t('com_tenant_settings_models_catalog_retired_free')}
            </span>
          </p>
        ) : null}
        {offered && row.upstream === 'unlisted' ? (
          <p className="text-text-secondary mt-1 text-xs">
            {t('com_tenant_settings_models_catalog_unlisted')}
          </p>
        ) : null}
      </Cell>
      <Cell label={t('com_tenant_settings_pool_col_default')}>
        {mine.length > 0 ? (
          <p className="text-sm break-words" data-testid={`model-default-${row.ref}`}>
            {mine.map((slot) => slot.label).join(', ')}
          </p>
        ) : (
          <p className="text-text-secondary text-xs">{t('com_tenant_settings_pool_none')}</p>
        )}
      </Cell>
      <Cell actions layout="stack">
        {off ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={!canWrite || !stageable}
            aria-label={t('com_tenant_settings_models_catalog_enable_label', { name: row.label })}
            onClick={() =>
              onChange(
                ['models', 'providers', row.providerIndex, 'models'],
                withEnabled(current, { id: row.id, label: row.label }),
              )
            }
          >
            {t('com_tenant_settings_pool_turn_on')}
          </Button>
        ) : null}
        {row.state === 'hidden' ? (
          <Button
            type="button"
            variant="ghost"
            className={TEXT_BUTTON}
            disabled={busy || !canWrite}
            aria-label={t('com_tenant_settings_models_catalog_show_label', { name: row.label })}
            onClick={() => onAction('show', row)}
          >
            {t('com_tenant_settings_models_catalog_show')}
          </Button>
        ) : null}
        {offered || off ? (
          <Button
            type="button"
            variant={offered ? 'outline' : 'ghost'}
            className="min-h-11 text-sm font-medium"
            aria-expanded={open}
            aria-controls={panel}
            aria-label={t('com_tenant_settings_pool_manage_named', { name: row.label })}
            onClick={() => setOpen(!open)}
          >
            {t('com_tenant_settings_pool_manage')}
          </Button>
        ) : null}
      </Cell>
    </GridRow>
  );
}

type Props = {
  /** The one provider whose models are drawn: an account panel mounts the table of the provider behind it. */
  providerId: string;
  config: Config;
  staged: Staged;
  catalog: ModelCatalog | undefined;
  /** The jobs as the service lists them: what runs where the file chooses no model. */
  jobs?: readonly ModelJob[];
  lang: string;
  canWrite: boolean;
  /** `users.manage`: the grants and role lists a model is named in. */
  canManage: boolean;
  onChange: Edit;
};

/**
 * The models of ONE provider, mounted by the Manage panel of the account or key behind it: one row per
 * model, with whether it is offered, new, off or retired and what it is the default of. Who may use which model is the access grid's, not
 * this table's. Turning a model on and making it a default are staged like every other edit; hiding a model and reading the provider's
 * list again are made at once and change no setting.
 */
export function ModelsTable({
  providerId,
  config,
  staged,
  catalog,
  jobs,
  lang,
  canWrite,
  canManage,
  onChange,
}: Props) {
  const t = useLocalize();
  const refresh = useRefreshModels();
  const act = useCatalogAction();
  const [filter, setFilter] = useState<ModelFilter>('all');
  const filterLabel = useId();
  const slotWords = {
    chat: t('com_tenant_settings_pool_slot_chat'),
    memory: t('com_tenant_settings_pool_slot_memory'),
    browser: t('com_tenant_settings_pool_slot_browser'),
    reading: t('com_tenant_settings_pool_slot_reading'),
    desktop: t('com_tenant_settings_pool_slot_desktop'),
    services: {
      skills: t(SERVICE_NAME.skills),
      research: t(SERVICE_NAME.research),
      titles: t(SERVICE_NAME.titles),
      quickPrompts: t(SERVICE_NAME.quickPrompts),
      writing: t(SERVICE_NAME.writing),
      secondRead: t(SERVICE_NAME.secondRead),
      agentDraft: t(SERVICE_NAME.agentDraft),
      initiative: t(SERVICE_NAME.initiative),
    },
  };
  const slots = slotsOf(config, staged, lang, slotWords, jobs);
  const rows = modelRows(config, staged, catalog).filter((row) => row.providerId === providerId);
  const counts = filterCounts(rows);
  const shown = rows.filter((row) => matchesFilter(filter, row));
  const listed = (catalog?.providers ?? []).filter((p) => p.id === providerId);
  const failing = listed.filter((p) => p.listable && p.ok === false);
  const checked = listed
    .filter((p) => p.listable && p.checkedAt !== null)
    .map((p) => p.checkedAt as string)
    .sort()
    .at(-1);
  const failure = refresh.error ?? act.error;

  return (
    <div className="flex flex-col gap-3" data-testid="models-table">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p
          className="text-text-secondary flex items-center gap-1.5 text-xs"
          data-testid="models-read"
        >
          {checked
            ? t('com_tenant_settings_models_catalog_read_ok', { age: formatAgo(checked, lang) })
            : t('com_tenant_settings_models_catalog_read_never')}
        </p>
        {canWrite ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11 gap-1.5"
            loading={refresh.isLoading}
            onClick={() => refresh.mutate({ provider: providerId })}
          >
            <RefreshCw aria-hidden="true" className="h-4 w-4" />
            {refresh.isLoading
              ? t('com_tenant_settings_models_catalog_read_all_busy')
              : t('com_tenant_settings_pool_read_again')}
          </Button>
        ) : null}
      </div>

      {failure ? (
        <Callout tone="error">
          {problemText(failure) || t('com_tenant_settings_models_catalog_action_failed')}
        </Callout>
      ) : null}
      {failing.length > 0 ? (
        <Callout tone="warn" className="flex flex-col gap-1">
          {failing.map((provider) => (
            <span key={provider.id} className="flex items-start gap-1.5">
              <TriangleAlert
                aria-hidden="true"
                className="text-status-warning mt-0.5 h-4 w-4 shrink-0"
              />
              <span>
                {provider.label}
                {': '}
                {t('com_tenant_settings_models_catalog_read_failed', {
                  age: provider.checkedAt ? formatAgo(provider.checkedAt, lang) : '',
                  reason: t(readCodeKey(provider.code)),
                })}
              </span>
            </span>
          ))}
        </Callout>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <span id={filterLabel} className="sr-only">
          {t('com_tenant_settings_pool_filter_legend')}
        </span>
        <ChoiceList
          variant="chips"
          label={t('com_tenant_settings_pool_filter_legend')}
          labelledBy={filterLabel}
          value={filter}
          onChange={(next) => setFilter(next as ModelFilter)}
          options={MODEL_FILTERS.map((id) => ({
            value: id,
            label: t('com_tenant_settings_pool_filter_count', {
              name: t(FILTER_NAME[id]),
              count: counts[id],
            }),
          }))}
        />
      </div>

      {shown.length === 0 ? (
        <p className="text-text-secondary text-sm">
          {t('com_tenant_settings_models_catalog_empty')}
        </p>
      ) : (
        <Grid
          label={t('com_tenant_settings_pool_models_title')}
          columns="models"
          testId="models-grid"
          headers={[
            { id: 'model', label: t('com_tenant_settings_pool_col_model') },
            { id: 'state', label: t('com_tenant_settings_pool_col_state') },
            { id: 'default', label: t('com_tenant_settings_pool_col_default') },
            { id: 'actions', label: t('com_tenant_settings_pool_col_actions') },
          ]}
        >
          {shown.map((row) => (
            <ModelLine
              key={row.ref}
              row={row}
              slots={slots}
              config={config}
              staged={staged}
              canWrite={canWrite}
              canManage={canManage}
              busy={act.isLoading}
              onChange={onChange}
              onAction={(action, target) =>
                act.mutate({ action, provider: target.providerId, models: [target.id] })
              }
            />
          ))}
        </Grid>
      )}
      <p className="text-text-secondary text-xs">{t('com_tenant_settings_pool_models_note')}</p>
    </div>
  );
}
