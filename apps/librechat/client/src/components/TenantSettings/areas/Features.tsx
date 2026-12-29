import { Fragment } from 'react';
import { Switch } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { Segmented } from '../Choices';
import { Field } from '../Fields';
import { currentValue, pick } from '../ops';
import { AreaIntro, Block, Callout, ENTER, SettingRow, card } from '../ui';
import InstallationCheck from './InstallationCheck';
import type { AreaProps } from './types';
import type { SchemaNode } from '../types';

/**
 * What each switch is, in plain words, and what has to be on first. The schema's own labels and help name the machinery
 * ("the `dispatch` server", "the local harness"); an administrator reads these instead. The prerequisites mirror the ones the
 * service enforces, so a switch that could not work is shown off with its reason instead of failing at save.
 */
export const FEATURE_GROUPS: Array<{
  id: 'agents' | 'browsing' | 'memory' | 'notices';
  features: Array<{ id: string; needs?: string[] }>;
}> = [
  {
    id: 'agents',
    features: [
      { id: 'escalation' },
      { id: 'answerFromHead', needs: ['escalation'] },
      { id: 'budgetGuard' },
      { id: 'subscriptionProxy' },
      { id: 'usageReport', needs: ['inboxPush'] },
      { id: 'initiative' },
      { id: 'outside' },
    ],
  },
  {
    id: 'browsing',
    features: [{ id: 'browser' }, { id: 'browserPanel', needs: ['browser', 'escalation'] }],
  },
  {
    id: 'memory',
    features: [
      { id: 'memory' },
      { id: 'skills' },
      { id: 'pages' },
      { id: 'artifacts' },
      { id: 'meilisearch' },
    ],
  },
  {
    id: 'notices',
    features: [
      { id: 'inboxPush' },
      { id: 'routineNotify' },
      { id: 'watch' },
      { id: 'eval' },
      { id: 'selfMonitor' },
    ],
  },
];

const KNOWN = new Set(FEATURE_GROUPS.flatMap((g) => g.features.map((f) => f.id)));

/** The names of the features in `needs` that are not on, given the staged state. */
export function missingFeatures(
  needs: string[] | undefined,
  isOn: (id: string) => boolean,
): string[] {
  return (needs ?? []).filter((id) => !isOn(id));
}

const CLEANUP_SCHEDULES = ['daily', 'weekly', 'off'] as const;

/**
 * How often Vera looks for something new, under the Initiative switch; its model is a row of Models and accounts. Drawn from
 * the service's own schema; a service that does not know it (an older one) draws nothing.
 */
function InitiativeSettings(p: AreaProps) {
  const localize = useLocalize();
  const every = p.schema.properties?.initiative?.properties?.every;
  if (!every) return null;
  const value = currentValue(p.state.config, p.staged, ['initiative', 'every']) ?? every.default;
  const dirty = JSON.stringify(['initiative', 'every']) in p.staged.edits;
  return (
    <div className="border-border-light mt-2 border-l pl-3" data-testid="initiative-settings">
      <span id="feat-initiative-every-label" className="text-sm font-medium">
        {pick(every['x-vera']?.label, p.lang)}
        {dirty ? (
          <span className="text-text-secondary ml-2 text-xs" aria-hidden="true">
            *
          </span>
        ) : null}
      </span>
      <div className="my-1.5">
        <Segmented
          label="feat-initiative-every-label"
          labelledBy="feat-initiative-every-label"
          value={typeof value === 'string' ? value : undefined}
          disabled={!p.canWrite}
          onChange={(next) => p.onChange(['initiative', 'every'], next)}
          options={(every.enum ?? []).map((option) => ({
            value: String(option),
            label: localize(`com_tenant_settings_feat_initiative_${option}` as TranslationKeys),
          }))}
        />
      </div>
      <p className="text-text-secondary text-xs">
        {localize('com_tenant_settings_feat_initiative_model')}
      </p>
    </div>
  );
}

/**
 * The memory cleanup's schedule, under the memory switch: when it runs, at what time, and how old an experience has to be
 * before it is archived. Drawn from the service's own schema; a service that does not know it (an older one) draws nothing.
 */
function MemoryCleanup(p: AreaProps) {
  const localize = useLocalize();
  const nodes = p.schema.properties?.memory?.properties?.cleanup?.properties;
  const schedule = nodes?.schedule;
  const at = nodes?.at;
  const age = nodes?.staleExperienceDays;
  if (!schedule && !at && !age) return null;
  const read = (key: string, node: SchemaNode | undefined) =>
    currentValue(p.state.config, p.staged, ['memory', 'cleanup', key]) ?? node?.default;
  /** The Field reads its value from the config: a value never set shows the schema's default. */
  const config = {
    ...(p.state.config as Record<string, unknown>),
    memory: {
      ...((p.state.config as { memory?: Record<string, unknown> }).memory ?? {}),
      cleanup: {
        ...(at?.default !== undefined ? { at: at.default } : {}),
        ...(age?.default !== undefined ? { staleExperienceDays: age.default } : {}),
        ...((p.state.config as { memory?: { cleanup?: Record<string, unknown> } }).memory
          ?.cleanup ?? {}),
      },
    },
  };
  const scheduleMeta = schedule?.['x-vera'];
  const dirty = JSON.stringify(['memory', 'cleanup', 'schedule']) in p.staged.edits;
  const shown = read('schedule', schedule);
  return (
    <div className="mt-4" data-testid="memory-cleanup-settings">
      <h4 className="text-sm font-semibold">
        {localize('com_tenant_settings_feat_cleanup_title')}
      </h4>
      <p className="text-text-secondary mt-0.5 text-xs">
        {localize('com_tenant_settings_feat_cleanup_help')}
      </p>
      <div className={cn(card, 'mt-2')}>
        {schedule ? (
          <SettingRow
            label={pick(scheduleMeta?.label, p.lang)}
            labelId="feat-cleanup-schedule-label"
            dirty={dirty}
          >
            <Segmented
              label="feat-cleanup-schedule-label"
              labelledBy="feat-cleanup-schedule-label"
              value={typeof shown === 'string' ? shown : undefined}
              disabled={!p.canWrite}
              onChange={(next) => p.onChange(['memory', 'cleanup', 'schedule'], next)}
              options={CLEANUP_SCHEDULES.filter(
                (v) => !schedule.enum || schedule.enum.includes(v),
              ).map((value) => ({
                value,
                label: localize(`com_tenant_settings_feat_cleanup_${value}` as TranslationKeys),
              }))}
            />
          </SettingRow>
        ) : null}
        {[
          ['at', at],
          ['staleExperienceDays', age],
        ].map(([key, node]) =>
          node ? (
            <Field
              key={key as string}
              id={`f-cleanup-${key as string}`}
              node={node as SchemaNode}
              path={['memory', 'cleanup', key as string]}
              config={config}
              staged={p.staged}
              lang={p.lang}
              onChange={p.onChange}
              disabled={!p.canWrite}
            />
          ) : null,
        )}
      </div>
    </div>
  );
}

const DESKTOP_PROBLEMS = {
  none: 'com_tenant_settings_desktop_no_image',
  download: 'com_tenant_settings_desktop_download_failed',
  room: 'com_tenant_settings_desktop_no_room',
  host: 'com_tenant_settings_desktop_host_image',
} as const;

/** Under the desktops' switch: before turning them off, what that closes and leaves; while they are on, why none opens. */
function DesktopNote(p: AreaProps) {
  const localize = useLocalize();
  const status = p.state.desktop;
  if (!status) {
    return null;
  }
  if (currentValue(p.state.config, p.staged, ['features', 'desktop']) !== true) {
    return status.open + status.drafts > 0 ? (
      <Callout tone="warn" icon role="status" className={cn('mb-3', ENTER)}>
        {localize('com_tenant_settings_desktop_off_warning', {
          open: status.open,
          drafts: status.drafts,
        })}
      </Callout>
    ) : null;
  }
  return status.problem ? (
    <Callout tone="warn" icon role="status" className="mb-3">
      {localize(DESKTOP_PROBLEMS[status.problem])}
    </Callout>
  ) : null;
}

export default function Features(p: AreaProps) {
  const localize = useLocalize();
  const nodes = p.schema.properties?.features?.properties ?? {};
  const isOn = (id: string) =>
    (currentValue(p.state.config, p.staged, ['features', id]) ?? nodes[id]?.default) === true;
  const name = (id: string) => localize(`com_tenant_settings_feat_${id}` as TranslationKeys);
  const others = Object.entries(nodes).filter(
    ([id, node]) => !KNOWN.has(id) && node['x-vera']?.editable !== false && node.type === 'boolean',
  );

  return (
    <div className={ENTER}>
      <AreaIntro
        title={localize('com_tenant_settings_area_features')}
        text={localize('com_tenant_settings_feat_intro')}
      />
      {!p.canWrite ? (
        <Callout tone="warn" className="mb-4">
          {localize('com_tenant_settings_read_only')}
        </Callout>
      ) : null}
      <InstallationCheck lang={p.lang} />
      {FEATURE_GROUPS.map((group) => {
        const present = group.features.filter((f) => nodes[f.id]);
        if (present.length === 0) return null;
        return (
          <Block
            key={group.id}
            title={localize(`com_tenant_settings_feat_group_${group.id}` as TranslationKeys)}
          >
            <ul className={card}>
              {present.map(({ id, needs }) => {
                const missing = missingFeatures(needs, isOn);
                const on = isOn(id);
                const dirty = JSON.stringify(['features', id]) in p.staged.edits;
                const labelId = `feat-${id}-label`;
                const blocked = !on && missing.length > 0;
                return (
                  <li key={id} className="py-3">
                    <div className="flex items-start justify-between gap-4">
                      <div className="min-w-0">
                        <span id={labelId} className="text-sm font-medium">
                          {name(id)}
                          {dirty ? (
                            <span className="text-text-secondary ml-2 text-xs" aria-hidden="true">
                              *
                            </span>
                          ) : null}
                        </span>
                        <p className="text-text-secondary mt-0.5 text-xs">
                          {localize(`com_tenant_settings_feat_${id}_help` as TranslationKeys)}
                        </p>
                        {blocked ? (
                          <p className={cn('text-text-primary mt-1 text-xs', ENTER)}>
                            {localize('com_tenant_settings_feat_needs', {
                              names: missing.map(name).join(', '),
                            })}
                          </p>
                        ) : null}
                      </div>
                      <Switch
                        aria-labelledby={labelId}
                        checked={on}
                        disabled={!p.canWrite || blocked}
                        onCheckedChange={(next) => p.onChange(['features', id], next)}
                      />
                    </div>
                    {/* Under its own switch, so that the next one does not read as its owner. */}
                    {id === 'initiative' && on ? <InitiativeSettings {...p} /> : null}
                  </li>
                );
              })}
            </ul>
            {group.id === 'memory' && isOn('memory') ? <MemoryCleanup {...p} /> : null}
          </Block>
        );
      })}
      {others.length > 0 ? (
        <Block title={localize('com_tenant_settings_feat_group_misc')}>
          <div className={card}>
            {others.map(([id, node]) => (
              <Fragment key={id}>
                <Field
                  id={`f-${id}`}
                  node={node}
                  path={['features', id]}
                  config={p.state.config}
                  staged={p.staged}
                  lang={p.lang}
                  onChange={p.onChange}
                />
                {id === 'desktop' ? <DesktopNote {...p} /> : null}
              </Fragment>
            ))}
          </div>
        </Block>
      ) : null}
    </div>
  );
}
