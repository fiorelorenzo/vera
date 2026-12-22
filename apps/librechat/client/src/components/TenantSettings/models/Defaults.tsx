import { useId, useState } from 'react';
import { Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { formatNumber } from '~/utils';
import { Segmented } from '../Choices';
import { currentValue } from '../ops';
import type { Staged } from '../ops';
import type { ModelJob, Path } from '../types';
import { CONTROL, card } from '../ui';
import { ModelPicker } from './ModelPicker';
import { parseLimit, providersOf, refLabel, splitRef } from './ops';

type Config = Record<string, any>;

type Common = {
  config: Config;
  staged: Staged;
  canWrite: boolean;
  /** The person's language: numbers are written with its separators. */
  lang?: string;
  onChange: (path: Path, value: unknown) => void;
};

/** A model reference by its name; with more than one provider the same model can come from two, so the provider is said too. */
export function useModelName(config: Config): (ref: string) => string {
  return (ref) => {
    const providers = providersOf(config);
    const name = refLabel(config, ref, false);
    const provider =
      providers.length > 1
        ? providers.find((entry) => entry.id === splitRef(ref)?.providerId)
        : undefined;
    return provider ? `${name} (${provider.label})` : name;
  };
}

/** What the "no model chosen" chip reads: the model Vera picks, by its name. */
export function useDefaultLabel(config: Config): (ref: string | null | undefined) => string {
  const t = useLocalize();
  const name = useModelName(config);
  return (ref) => {
    if (ref === null) return t('com_tenant_settings_models_default_none');
    if (ref === undefined) return t('com_tenant_settings_models_default');
    return t('com_tenant_settings_models_default_model', { model: name(ref) });
  };
}

/**
 * The model one voice answers with, picked from every model the providers serve, or left to Vera: the voice's own editor shows it. The edit
 * is staged at the voice's `model` and reviewed in the foot bar.
 */
export function VoiceModelControl({
  index,
  voiceId,
  jobs,
  label,
  labelledBy,
  ...p
}: Common & {
  index: number;
  voiceId: string;
  jobs?: readonly ModelJob[];
  label: string;
  labelledBy?: string;
}) {
  const t = useLocalize();
  const defaultLabel = useDefaultLabel(p.config);
  const path: Path = ['voices', index, 'model'];
  const value = currentValue(p.config, p.staged, path);
  const chosen = typeof value === 'string' && value !== '' ? value : undefined;
  const job = jobs?.find((entry) => entry.id === `voice:${voiceId}`);
  const delegated = job?.kind === 'delegated' ? job.fallback : null;
  return (
    <>
      <ModelPicker
        config={p.config}
        label={label}
        labelledBy={labelledBy}
        value={chosen}
        disabled={!p.canWrite}
        clearLabel={defaultLabel(job?.kind === 'delegated' ? job.direct : job?.fallback)}
        onClear={() => p.onChange(path, undefined)}
        onChange={(next) => p.onChange(path, next)}
      />
      {delegated != null && chosen === undefined ? (
        <p className="text-text-secondary mt-1.5 text-xs">
          {t('com_tenant_settings_models_default_delegated', {
            model: refLabel(p.config, delegated, false),
          })}
        </p>
      ) : null}
    </>
  );
}

/** A whole-number limit: held as typed, stored only while it is a number above zero. */
function LimitRow({
  id,
  label,
  help,
  path,
  ...p
}: Common & { id: string; label: string; help: string; path: Path }) {
  const t = useLocalize();
  const stored = currentValue(p.config, p.staged, path);
  const [text, setText] = useState(typeof stored === 'number' ? formatNumber(stored, p.lang) : '');
  const bad = text.trim() !== '' && parseLimit(text) === null;
  return (
    <div className="flex flex-col gap-1.5 py-3">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <p id={`${id}-help`} className="text-text-secondary text-xs">
        {help}
      </p>
      <Input
        id={id}
        className={`${CONTROL} sm:max-w-xs`}
        inputMode="numeric"
        autoComplete="off"
        value={text}
        disabled={!p.canWrite}
        aria-invalid={bad}
        aria-describedby={bad ? `${id}-help ${id}-problem` : `${id}-help`}
        onChange={(e) => {
          setText(e.target.value);
          const next = parseLimit(e.target.value);
          if (next !== null) p.onChange(path, next);
        }}
      />
      {bad ? (
        <p id={`${id}-problem`} role="alert" className="text-status-error text-xs">
          {t('com_tenant_settings_models_limit_bad')}
        </p>
      ) : null}
    </div>
  );
}

/**
 * What the model table does not hold: the language conversation titles are written in and the longest context and answer a model is
 * asked for. Which model each use starts on is the model's own panel (`ModelsTable`), never typed twice.
 */
export function ModelLimits(p: Common) {
  const t = useLocalize();
  const base = useId();
  const languagePath: Path = ['models', 'titles', 'language'];
  const language = currentValue(p.config, p.staged, languagePath);
  return (
    <ul className={card}>
      <li className="py-3">
        <h4 id={`${base}-language`} className="text-sm font-medium">
          {t('com_tenant_settings_models_titles_language')}
        </h4>
        <p className="text-text-secondary mb-2 text-xs">
          {t('com_tenant_settings_models_titles_language_help')}
        </p>
        <Segmented
          label={t('com_tenant_settings_models_titles_language')}
          value={typeof language === 'string' ? language : undefined}
          disabled={!p.canWrite}
          onChange={(next) => p.onChange(languagePath, next)}
          options={[
            { value: 'conversation', label: t('com_tenant_settings_models_titles_conversation') },
            { value: 'locale', label: t('com_tenant_settings_models_titles_locale') },
          ]}
        />
      </li>
      <li>
        <LimitRow
          {...p}
          id={`${base}-context`}
          path={['models', 'defaults', 'maxContextTokens']}
          label={t('com_tenant_settings_models_limit_context')}
          help={t('com_tenant_settings_models_limit_context_help')}
        />
      </li>
      <li>
        <LimitRow
          {...p}
          id={`${base}-output`}
          path={['models', 'defaults', 'maxOutputTokens']}
          label={t('com_tenant_settings_models_limit_output')}
          help={t('com_tenant_settings_models_limit_output_help')}
        />
      </li>
    </ul>
  );
}
