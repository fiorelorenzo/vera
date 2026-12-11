import { useId, useState } from 'react';
import { ChevronDown, Plus } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { CONTROL, DANGER, ENTER } from '../ui';
import { modelIdProblem, priceFrom, priceTexts, tidyName, usesOfModel, withModel } from './ops';
import type { ModelPrice, PriceTexts, ProviderModel } from './ops';
import { useWords } from './uses';

type Props = {
  providerId: string;
  models: ProviderModel[];
  config: Record<string, any>;
  lang: string;
  canWrite: boolean;
  /** Stage the whole list: it is one value in the configuration, reviewed in the foot bar like any other edit. */
  onChange: (next: ProviderModel[]) => void;
};

const FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
const FIELD_LABEL = {
  input: 'com_tenant_settings_models_price_input',
  output: 'com_tenant_settings_models_price_output',
  cacheRead: 'com_tenant_settings_models_price_cache_read',
  cacheWrite: 'com_tenant_settings_models_price_cache_write',
} as const;

/** A model's optional price per million tokens. A price needs input and output; what is half typed is held here and never stored. */
function PriceFields({
  model,
  disabled,
  onPrice,
}: {
  model: ProviderModel;
  disabled: boolean;
  onPrice: (price: ModelPrice | null) => void;
}) {
  const t = useLocalize();
  const base = useId();
  const [open, setOpen] = useState(model.price !== undefined);
  const [texts, setTexts] = useState<PriceTexts>(() => priceTexts(model.price));
  const result = priceFrom(texts);
  const edit = (field: (typeof FIELDS)[number], value: string) => {
    const next = { ...texts, [field]: value };
    setTexts(next);
    const parsed = priceFrom(next);
    if (parsed.kind === 'none') onPrice(null);
    else if (parsed.kind === 'price') onPrice(parsed.price);
  };
  return (
    <div className="mt-2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={`${base}-panel`}
        className="text-text-secondary hover:text-text-primary flex min-h-11 items-center gap-1.5 rounded-lg text-xs font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
        onClick={() => setOpen(!open)}
      >
        {t('com_tenant_settings_models_price_toggle', { name: model.label })}
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'h-4 w-4 motion-safe:transition-transform motion-safe:duration-150',
            open && 'rotate-180',
          )}
        />
      </button>
      {open ? (
        <div id={`${base}-panel`} className={cn('mt-1 flex flex-col gap-2', ENTER)}>
          <p className="text-text-secondary text-xs">
            {t('com_tenant_settings_models_price_help')}
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            {FIELDS.map((field) => (
              <div key={field} className="flex flex-col gap-1">
                <label htmlFor={`${base}-${field}`} className="text-xs font-medium">
                  {t(FIELD_LABEL[field])}
                </label>
                <Input
                  id={`${base}-${field}`}
                  className={CONTROL}
                  inputMode="decimal"
                  autoComplete="off"
                  disabled={disabled}
                  value={texts[field]}
                  aria-invalid={result.kind === 'problem'}
                  onChange={(e) => edit(field, e.target.value)}
                />
              </div>
            ))}
          </div>
          {result.kind === 'problem' ? (
            <p role="alert" className="text-status-error text-xs">
              {t(
                result.problem === 'bad'
                  ? 'com_tenant_settings_models_price_bad'
                  : 'com_tenant_settings_models_price_both',
              )}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The models of a saved provider: each one's name (its id is the provider's own and stays as it is), an optional price, and Remove, which
 * is not offered for a model a voice, the routing or an internal service still uses, nor for the last model. Adding takes an id and a name. Every
 * change is staged as the provider's whole list and reviewed in the foot bar.
 */
export function ModelsEditor({ providerId, models, config, lang, canWrite, onChange }: Props) {
  const t = useLocalize();
  const words = useWords(config, lang);
  const base = useId();
  const [newId, setNewId] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const idBad =
    newId.trim() === ''
      ? null
      : modelIdProblem(
          newId,
          models.map((m) => m.id),
        );
  const canAdd = canWrite && newId.trim() !== '' && idBad === null && tidyName(newLabel) !== '';

  const add = () => {
    onChange([...models, { id: newId.trim(), label: tidyName(newLabel) }]);
    setNewId('');
    setNewLabel('');
  };

  return (
    <div className="flex flex-col gap-3">
      <ul className="divide-border-light divide-y">
        {models.map((model) => {
          const uses = usesOfModel(config, providerId, model.id);
          const blocked = uses.length > 0 || models.length === 1;
          const labelId = `${base}-label-${model.id}`;
          return (
            <li key={model.id} className="py-3" data-testid={`model-${model.id}`}>
              <div className="flex flex-wrap items-end gap-2">
                <div className="flex min-w-0 flex-[1_1_14rem] flex-col gap-1">
                  <label htmlFor={labelId} className="text-xs font-medium">
                    {t('com_tenant_settings_models_row_label')}
                  </label>
                  <Input
                    id={labelId}
                    className={CONTROL}
                    autoComplete="off"
                    disabled={!canWrite}
                    value={model.label}
                    aria-invalid={tidyName(model.label) === ''}
                    onChange={(e) =>
                      onChange(withModel(models, model.id, { label: e.target.value }))
                    }
                  />
                </div>
                <Button
                  type="button"
                  variant="outline"
                  className={DANGER}
                  disabled={!canWrite || blocked}
                  aria-label={t('com_tenant_settings_models_row_remove_label', {
                    name: model.label,
                  })}
                  onClick={() => onChange(models.filter((m) => m.id !== model.id))}
                >
                  {t('com_tenant_settings_models_row_remove')}
                </Button>
              </div>
              <p className="text-text-secondary mt-1 text-xs break-all">
                {t('com_tenant_settings_models_model_id', { id: model.id })}
              </p>
              {tidyName(model.label) === '' ? (
                <p role="alert" className="text-status-error text-xs">
                  {t('com_tenant_settings_models_row_label_empty')}
                </p>
              ) : null}
              {uses.length > 0 ? (
                <p className="text-text-secondary text-xs">
                  {t('com_tenant_settings_models_row_in_use', { names: words(uses) })}
                </p>
              ) : null}
              {uses.length === 0 && models.length === 1 ? (
                <p className="text-text-secondary text-xs">
                  {t('com_tenant_settings_models_row_last')}
                </p>
              ) : null}
              <PriceFields
                model={model}
                disabled={!canWrite}
                onPrice={(price) => onChange(withModel(models, model.id, { price }))}
              />
            </li>
          );
        })}
      </ul>
      <div className="border-border-light flex flex-col gap-2 rounded-lg border p-3">
        <p className="text-sm font-medium">{t('com_tenant_settings_models_new_title')}</p>
        <div className="flex flex-wrap items-start gap-2">
          <div className="flex min-w-0 flex-[1_1_12rem] flex-col gap-1">
            <label htmlFor={`${base}-new-id`} className="text-xs font-medium">
              {t('com_tenant_settings_models_row_id')}
            </label>
            <Input
              id={`${base}-new-id`}
              className={CONTROL}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              disabled={!canWrite}
              value={newId}
              aria-invalid={idBad !== null}
              onChange={(e) => setNewId(e.target.value)}
            />
            {idBad ? (
              <p role="alert" className="text-status-error text-xs">
                {t(
                  idBad === 'taken'
                    ? 'com_tenant_settings_models_row_id_taken'
                    : 'com_tenant_settings_models_row_id_space',
                )}
              </p>
            ) : null}
          </div>
          <div className="flex min-w-0 flex-[1_1_12rem] flex-col gap-1">
            <label htmlFor={`${base}-new-label`} className="text-xs font-medium">
              {t('com_tenant_settings_models_row_label')}
            </label>
            <Input
              id={`${base}-new-label`}
              className={CONTROL}
              autoComplete="off"
              disabled={!canWrite}
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
            />
          </div>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 gap-1.5 self-end"
            disabled={!canAdd}
            onClick={add}
          >
            <Plus aria-hidden="true" className="h-4 w-4" />
            {t('com_tenant_settings_models_new_add')}
          </Button>
        </div>
      </div>
    </div>
  );
}
