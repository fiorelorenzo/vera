import { useId } from 'react';
import { Textarea } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { ChoiceList, Segmented } from '../Choices';
import { Field } from '../Fields';
import { currentValue, pick } from '../ops';
import { ModelPicker } from '../models/ModelPicker';
import {
  AGENT_ROLES,
  ROLE_WORDS,
  THINKING_LEVELS,
  THINKING_WORDS,
  agentModelGroups,
} from '../agent/roles';
import { AreaIntro, Block, Callout, ENTER, SettingRow, card } from '../ui';
import type { Path, SchemaNode } from '../types';
import type { AreaProps } from './types';

type Config = Record<string, any>;

const AGENT: Path = ['dispatch', 'agent'];

/** What a setting holds when the file says nothing: the schema's own default, so a switch that is on by default reads as on. */
function withDefaults(config: Config, node: SchemaNode | undefined): Config {
  const memory = node?.properties?.memory?.properties;
  const skills = node?.properties?.skills?.properties;
  const agent = config.dispatch?.agent ?? {};
  return {
    ...config,
    dispatch: {
      ...(config.dispatch ?? {}),
      agent: {
        ...agent,
        memory: {
          ...(memory?.enabled?.default === undefined ? {} : { enabled: memory.enabled.default }),
          ...(memory?.recallTimeoutMs?.default === undefined
            ? {}
            : { recallTimeoutMs: memory.recallTimeoutMs.default }),
          // The agent recalls at the start and keeps the transcript unless told not to: a switch the file does not mention reads as on.
          autoRecall: true,
          autoRetain: true,
          ...(agent.memory ?? {}),
        },
        skills: {
          ...(skills?.enabled?.default === undefined ? {} : { enabled: skills.enabled.default }),
          ...(agent.skills ?? {}),
        },
      },
    },
  };
}

/**
 * What the coding agent does in an assignment (`dispatch.agent`, LOR-1125): the model of each of its roles, how hard it thinks, its memory, the installation's
 * standing instructions and the skills it may not use. Each new assignment is configured from what is saved here, never from a machine: a change applies to the
 * next one and restarts nothing. Everything is staged and reviewed in the foot bar like any other setting; the service refuses a model the agent cannot use.
 */
export default function Agent(p: AreaProps) {
  const t = useLocalize();
  const base = useId();
  const node = p.schema.properties?.dispatch?.properties?.agent;
  const config = withDefaults(p.state.config as Config, node);
  const groups = agentModelGroups(p.state.config as Config);
  const disabled = !p.canWrite;
  const field = (path: string[], id: string) => {
    const leaf = path.reduce<SchemaNode | undefined>((n, key) => n?.properties?.[key], node);
    return leaf ? (
      <Field
        key={id}
        id={`${base}-${id}`}
        node={leaf}
        path={[...AGENT, ...path]}
        config={config}
        staged={p.staged}
        lang={p.lang}
        onChange={p.onChange}
        disabled={disabled}
      />
    ) : null;
  };
  const thinking = currentValue(config, p.staged, [...AGENT, 'thinking']);
  const rules = currentValue(config, p.staged, [...AGENT, 'rules']);
  const rulesMeta = node?.properties?.rules?.['x-assistant'];
  const rulesId = `${base}-rules`;
  const budgetMeta = node?.properties?.memory?.properties?.recallBudget?.['x-assistant'];
  const budget = currentValue(config, p.staged, [...AGENT, 'memory', 'recallBudget']);

  return (
    <div className={ENTER}>
      <AreaIntro
        title={t('com_tenant_settings_area_agent')}
        text={t('com_tenant_settings_agent_intro')}
      />
      {!p.canWrite ? (
        <Callout tone="warn" className="mb-4">
          {t('com_tenant_settings_read_only')}
        </Callout>
      ) : null}

      <Block
        title={t('com_tenant_settings_agent_models_title')}
        help={t('com_tenant_settings_agent_models_help')}
      >
        {groups.length === 0 ? (
          <Callout tone="info">{t('com_tenant_settings_agent_models_none')}</Callout>
        ) : (
          <ul className={card} data-testid="agent-models">
            {AGENT_ROLES.map((role) => {
              const path: Path = [...AGENT, 'models', role];
              const value = currentValue(config, p.staged, path);
              const labelId = `${base}-model-${role}`;
              return (
                <li key={role}>
                  <SettingRow
                    label={t(ROLE_WORDS[role].name)}
                    labelId={labelId}
                    help={t(ROLE_WORDS[role].help)}
                    dirty={JSON.stringify(path) in p.staged.edits}
                  >
                    <ModelPicker
                      config={p.state.config as Config}
                      label={t(ROLE_WORDS[role].name)}
                      labelledBy={labelId}
                      groups={groups}
                      value={typeof value === 'string' ? value : undefined}
                      disabled={disabled}
                      clearLabel={t('com_tenant_settings_agent_own_choice')}
                      onChange={(ref) => p.onChange(path, ref)}
                      onClear={() => p.onChange(path, undefined)}
                    />
                  </SettingRow>
                </li>
              );
            })}
          </ul>
        )}
      </Block>

      <Block
        title={t('com_tenant_settings_agent_thinking_title')}
        help={t('com_tenant_settings_agent_thinking_help')}
      >
        <div className={card}>
          <div className="py-3">
            <ChoiceList
              variant="chips"
              label={t('com_tenant_settings_agent_thinking_title')}
              disabled={disabled}
              value={typeof thinking === 'string' ? thinking : ''}
              onChange={(next) =>
                p.onChange([...AGENT, 'thinking'], next === '' ? undefined : next)
              }
              options={[
                { value: '', label: t('com_tenant_settings_agent_thinking_own') },
                ...THINKING_LEVELS.map((level) => ({
                  value: level,
                  label: t(THINKING_WORDS[level]),
                })),
              ]}
            />
          </div>
        </div>
      </Block>

      <Block title={t('com_tenant_settings_agent_memory_title')}>
        <div className={card}>
          {field(['memory', 'enabled'], 'memory-enabled')}
          {field(['memory', 'autoRecall'], 'memory-recall')}
          {field(['memory', 'autoRetain'], 'memory-retain')}
          {budgetMeta ? (
            <SettingRow
              label={pick(budgetMeta.label, p.lang)}
              labelId={`${base}-budget-label`}
              dirty={JSON.stringify([...AGENT, 'memory', 'recallBudget']) in p.staged.edits}
            >
              <Segmented
                label={`${base}-budget-label`}
                labelledBy={`${base}-budget-label`}
                disabled={disabled}
                value={typeof budget === 'string' ? budget : 'mid'}
                onChange={(next) => p.onChange([...AGENT, 'memory', 'recallBudget'], next)}
                options={[
                  { value: 'low', label: t('com_tenant_settings_agent_budget_low') },
                  { value: 'mid', label: t('com_tenant_settings_agent_budget_mid') },
                  { value: 'high', label: t('com_tenant_settings_agent_budget_high') },
                ]}
              />
            </SettingRow>
          ) : null}
          {field(['memory', 'recallTimeoutMs'], 'memory-timeout')}
        </div>
      </Block>

      <Block title={t('com_tenant_settings_agent_rules_title')}>
        <div className={card}>
          <SettingRow
            label={pick(rulesMeta?.label, p.lang)}
            labelId={`${rulesId}-label`}
            help={pick(rulesMeta?.help, p.lang)}
            dirty={JSON.stringify([...AGENT, 'rules']) in p.staged.edits}
          >
            <Textarea
              id={rulesId}
              aria-labelledby={`${rulesId}-label`}
              rows={6}
              maxLength={8000}
              disabled={disabled}
              className="border-border-medium bg-surface-secondary rounded-lg border"
              value={typeof rules === 'string' ? rules : ''}
              onChange={(e) =>
                p.onChange([...AGENT, 'rules'], e.target.value === '' ? undefined : e.target.value)
              }
            />
          </SettingRow>
        </div>
      </Block>

      <Block title={t('com_tenant_settings_agent_skills_title')}>
        <div className={card}>
          {field(['skills', 'enabled'], 'skills-enabled')}
          {field(['skills', 'ignored'], 'skills-ignored')}
        </div>
      </Block>
    </div>
  );
}
