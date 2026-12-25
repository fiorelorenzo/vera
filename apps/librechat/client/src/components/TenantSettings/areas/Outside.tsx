import { Switch } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { currentValue, pick } from '../ops';
import { AreaIntro, Block, Callout, ENTER, SettingRow, card } from '../ui';
import { Pick } from '../code/parts';
import type { AreaProps } from './types';
import type { Path } from '../types';

/** The levels of a function (`src/tenant/outside.mjs`), each holding the ones before it. */
const LEVELS = ['closed', 'read', 'write', 'send'] as const;
const KEPT_LEVELS = LEVELS.slice(0, 3);
const DURATIONS = [7, 30, 90];
/** The select's value for a level that is not set: what paired machines had before there were levels, and nothing for anybody else. */
const AS_TODAY = '';

type Config = {
  servers?: {
    name: string;
    title?: string;
    owner?: string;
    personal?: boolean;
    auth?: { ref?: string };
    outside?: string;
  }[];
  voices?: { id: string; label?: string | { en?: string; it?: string }; owner?: string }[];
  roles?: { name: string; admin?: boolean; grants?: string[] }[];
  access?: { member?: { grants?: string[] } };
};

type Level = {
  id: string;
  path: Path;
  name: string;
  options: readonly string[];
  /** What the function holds while nothing is set: as today, except a voice, which no machine reaches. */
  unset: typeof AS_TODAY | 'closed';
};

export default function Outside(p: AreaProps) {
  const localize = useLocalize();
  const config = p.state.config as Config;
  const read = (path: Path) => currentValue(p.state.config, p.staged, path);
  const dirty = (path: Path) => JSON.stringify(path) in p.staged.edits;
  const own = new Set(p.state.ownServices ?? []);
  const sends = new Set(p.state.sendConnectors ?? []);
  const level = (id: string) => localize(`com_tenant_settings_outside_${id}` as TranslationKeys);

  const fixed: Level[] = (['memory', 'skills', 'projects'] as const).map((key) => ({
    id: key,
    path: ['outside', key],
    name: level(`function_${key}`),
    options: KEPT_LEVELS,
    unset: AS_TODAY,
  }));
  const connectors: Level[] = (config.servers ?? []).flatMap((server, index) =>
    // The projects service is the Projects row above; the service's own list does not name it, since a role picks connectors, not that.
    server.owner ||
    server.personal ||
    own.has(server.name) ||
    (server.name === 'projects' && server.auth?.ref === 'PROJECTS_API_KEY')
      ? []
      : [
          {
            id: `server-${server.name}`,
            path: ['servers', index, 'outside'],
            name: server.title ?? server.name,
            // A connector with nothing to send stops at write; a `send` already saved for it stays shown.
            options: sends.has(server.name) || server.outside === 'send' ? LEVELS : KEPT_LEVELS,
            unset: AS_TODAY,
          },
        ],
  );
  const personal: Level = {
    id: 'personal',
    path: ['outside', 'personalConnectors'],
    name: level('function_personal'),
    options: LEVELS,
    unset: AS_TODAY,
  };
  const voices: Level[] = (config.voices ?? []).flatMap((voice, index) =>
    voice.owner
      ? []
      : [
          {
            id: `voice-${voice.id}`,
            path: ['voices', index, 'outside'],
            name: localize('com_tenant_settings_outside_ask_voice', {
              name:
                typeof voice.label === 'string'
                  ? voice.label
                  : pick(voice.label, p.lang) || voice.id,
            }),
            options: ['closed', 'open'],
            unset: 'closed',
          },
        ],
  );

  const on = read(['features', 'outside']) === true;
  const days = (read(['outside', 'maxDays']) as number | undefined) ?? 90;
  const savedDays = (currentValue(p.state.config, { ...p.staged, edits: {} }, [
    'outside',
    'maxDays',
  ]) ?? 90) as number;
  const connectRoles = [
    localize('com_tenant_settings_outside_administrators'),
    ...(config.roles ?? [])
      .filter((role) => !role.admin && role.grants?.includes('outside.connect'))
      .map((role) => role.name),
    ...(config.access?.member?.grants?.includes('outside.connect')
      ? [localize('com_tenant_settings_outside_members')]
      : []),
  ];

  return (
    <div className={ENTER}>
      <AreaIntro
        title={localize('com_tenant_settings_area_outside')}
        text={localize('com_tenant_settings_area_outside_text')}
      />
      {!p.canWrite ? (
        <Callout tone="warn" className="mb-4">
          {localize('com_tenant_settings_read_only')}
        </Callout>
      ) : null}
      <Callout tone="info" className="mb-4">
        {localize('com_tenant_settings_outside_not_yet')}
      </Callout>
      <div className={card}>
        <div className="flex items-start justify-between gap-4 py-3">
          <div className="min-w-0">
            <span id="outside-switch-label" className="text-sm font-medium">
              {localize('com_tenant_settings_outside_switch')}
            </span>
            <p className="text-text-secondary mt-0.5 text-xs">
              {localize('com_tenant_settings_outside_switch_help')}
            </p>
          </div>
          <Switch
            aria-labelledby="outside-switch-label"
            checked={on}
            disabled={!p.canWrite}
            onCheckedChange={(next) => p.onChange(['features', 'outside'], next)}
          />
        </div>
      </div>

      <Block
        title={localize('com_tenant_settings_outside_functions')}
        help={localize('com_tenant_settings_outside_functions_help')}
      >
        <div className={card}>
          {[...fixed, ...connectors, personal, ...voices].map((fn) => {
            const value = (read(fn.path) as string | undefined) ?? fn.unset;
            const labelId = `outside-${fn.id}-label`;
            return (
              <SettingRow key={fn.id} label={fn.name} labelId={labelId} dirty={dirty(fn.path)}>
                <Pick
                  labelId={labelId}
                  value={value}
                  disabled={!p.canWrite}
                  onChange={(next) => p.onChange(fn.path, next === AS_TODAY ? undefined : next)}
                  options={[
                    // Offered only while the saved file sets nothing: a level once saved is never unset.
                    ...(fn.unset === AS_TODAY &&
                    currentValue(p.state.config, { ...p.staged, edits: {} }, fn.path) === undefined
                      ? [{ value: AS_TODAY, label: level('as_today') }]
                      : []),
                    ...fn.options.map((option) => ({ value: option, label: level(option) })),
                  ]}
                />
              </SettingRow>
            );
          })}
        </div>
      </Block>

      <Block title={localize('com_tenant_settings_outside_levels')}>
        <dl className={card}>
          {(['as_today', ...LEVELS, 'never'] as const).map((id) => (
            <div key={id} className="py-3">
              <dt className="text-sm font-medium">{level(id)}</dt>
              <dd className="text-text-secondary mt-0.5 text-xs">{level(`${id}_help`)}</dd>
            </div>
          ))}
        </dl>
      </Block>

      <Block title={localize('com_tenant_settings_outside_limits')}>
        <div className={card}>
          <SettingRow
            label={localize('com_tenant_settings_outside_days')}
            labelId="outside-days-label"
            help={localize('com_tenant_settings_outside_days_help')}
            dirty={dirty(['outside', 'maxDays'])}
          >
            <Pick
              labelId="outside-days-label"
              value={String(days)}
              disabled={!p.canWrite}
              onChange={(next) => p.onChange(['outside', 'maxDays'], Number(next))}
              options={[...new Set([...DURATIONS, savedDays, days])]
                .sort((a, b) => a - b)
                .map((count) => ({
                  value: String(count),
                  label: localize('com_tenant_settings_outside_days_count', { count }),
                }))}
            />
          </SettingRow>
          <SettingRow
            label={localize('com_tenant_settings_outside_who')}
            help={localize('com_tenant_settings_outside_who_help')}
          >
            <p className="text-sm">{connectRoles.join(', ')}</p>
          </SettingRow>
        </div>
      </Block>
    </div>
  );
}
