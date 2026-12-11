import { Plus, X } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { CONTROL } from '../ui';
import { modelIdProblem } from './ops';
import type { ModelDraft } from './ops';

/**
 * The models a new provider serves, as rows the person types: the provider's own id (it may hold a "/") and the name to show. A row
 * can be taken away and another added; the dialog sends only the rows that are complete and not repeated.
 */
export function ModelRows({
  rows,
  onChange,
  idPrefix,
}: {
  rows: ModelDraft[];
  onChange: (next: ModelDraft[]) => void;
  idPrefix: string;
}) {
  const t = useLocalize();
  const set = (at: number, change: Partial<ModelDraft>) =>
    onChange(rows.map((row, i) => (i === at ? { ...row, ...change } : row)));
  return (
    <div className="flex flex-col gap-3">
      <ul className="flex flex-col gap-3">
        {rows.map((row, at) => {
          const taken = rows.filter((_, i) => i !== at).map((other) => other.id.trim());
          const problem = row.id.trim() === '' ? null : modelIdProblem(row.id, taken);
          return (
            <li
              key={at}
              className="border-border-light flex flex-col gap-2 rounded-lg border p-3 sm:flex-row sm:items-start"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <label htmlFor={`${idPrefix}-id-${at}`} className="text-xs font-medium">
                  {t('com_tenant_settings_models_row_id')}
                </label>
                <Input
                  id={`${idPrefix}-id-${at}`}
                  className={CONTROL}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={row.id}
                  aria-invalid={problem !== null}
                  aria-describedby={problem ? `${idPrefix}-id-${at}-problem` : undefined}
                  onChange={(e) => set(at, { id: e.target.value })}
                />
                {problem ? (
                  <p
                    id={`${idPrefix}-id-${at}-problem`}
                    role="alert"
                    className="text-status-error text-xs"
                  >
                    {t(
                      problem === 'taken'
                        ? 'com_tenant_settings_models_row_id_taken'
                        : 'com_tenant_settings_models_row_id_space',
                    )}
                  </p>
                ) : null}
              </div>
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <label htmlFor={`${idPrefix}-label-${at}`} className="text-xs font-medium">
                  {t('com_tenant_settings_models_row_label')}
                </label>
                <Input
                  id={`${idPrefix}-label-${at}`}
                  className={CONTROL}
                  autoComplete="off"
                  value={row.label}
                  onChange={(e) => set(at, { label: e.target.value })}
                />
              </div>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 gap-1.5 self-end"
                disabled={rows.length === 1}
                aria-label={t('com_tenant_settings_models_row_remove_label', {
                  name: row.label.trim() || row.id.trim() || `${at + 1}`,
                })}
                onClick={() => onChange(rows.filter((_, i) => i !== at))}
              >
                <X aria-hidden="true" className="h-4 w-4" />
                {t('com_tenant_settings_models_row_remove')}
              </Button>
            </li>
          );
        })}
      </ul>
      <Button
        type="button"
        variant="outline"
        className="min-h-11 gap-1.5 self-start"
        onClick={() => onChange([...rows, { id: '', label: '' }])}
      >
        <Plus aria-hidden="true" className="h-4 w-4" />
        {t('com_tenant_settings_models_row_add')}
      </Button>
    </div>
  );
}
