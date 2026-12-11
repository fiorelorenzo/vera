import { useId, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { isEmail } from '../accounts/ops';
import type { Grant } from '../accounts/types';
import { CONTROL, Callout, FormRow, SELECT } from '../ui';
import {
  ALL_MODELS,
  isAllModels,
  grantAllows,
  roleWho,
  setModels,
  toggleAllModels,
  toggleModel,
  whoKind,
} from './grants';
import { useHolderName } from './uses';

type Listed = { id: string; label: string };

type Props = {
  /** The grants as they stand now: the grid keeps no copy, every change goes up through `onChange`. */
  grants: readonly Grant[];
  /** The account's models: the columns. */
  models: readonly Listed[];
  /** People an administrator can add (emails). */
  people: readonly string[];
  /** Role names that can be added (`member` included). */
  roles: readonly string[];
  /** Internal services that can be added, as holder strings (`service:translation`): a plan account only. */
  services?: readonly string[];
  /** Said, amber, while nobody is listed. */
  emptyWarning: string;
  /** Said under the grid (what an administrator has without being listed). */
  note?: string;
  disabled?: boolean;
  /** Said when `disabled` is because of a missing permission. */
  denied?: string;
  onChange: (next: Grant[]) => void;
};

const HEAD = 'px-3 py-2 text-left text-xs font-semibold text-text-secondary';
const BOX_CELL = 'px-1 text-center align-middle';

/** One tick: a box at least 44px square, named for its row and its column, that a keyboard reaches and a screen reader announces in the table. */
function Tick({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: () => void;
}) {
  return (
    <td className={BOX_CELL}>
      <label className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center">
        <input
          type="checkbox"
          className="h-5 w-5"
          aria-label={label}
          checked={checked}
          disabled={disabled}
          onChange={onChange}
        />
      </label>
    </td>
  );
}

/**
 * Who uses an account or a key, with which models (LOR-835): rows are the people, roles and services that hold a grant, columns are the
 * models of the account, plus "all models" (which also takes the models added later). A person or a role is added from a list of the
 * ones not yet in the grid, or by an email; a row with its last model unticked, or taken off, goes. It changes nothing itself: the
 * caller saves the list it is given back (a service call for a plan account, a staged edit for a key).
 */
export function AccessGrid({
  grants,
  models,
  people,
  roles,
  services = [],
  emptyWarning,
  note,
  disabled,
  denied,
  onChange,
}: Props) {
  const t = useLocalize();
  const nameOf = useHolderName();
  const pickId = useId();
  const addressId = useId();
  const [picked, setPicked] = useState('');
  const [typed, setTyped] = useState('');
  const ids = models.map((model) => model.id);
  const listed = new Set(grants.map((grant) => grant.who));
  const address = typed.trim().toLowerCase();
  const addable = isEmail(address) && !listed.has(address);
  const offeredRoles = roles.map(roleWho).filter((who) => !listed.has(who));
  const offeredPeople = people.filter((who) => !listed.has(who));
  const offeredServices = services.filter((who) => !listed.has(who));
  const hasOffer = offeredRoles.length + offeredPeople.length + offeredServices.length > 0;

  const add = (who: string) => onChange([...grants, { who, models: [ALL_MODELS] }]);

  return (
    <div className="flex flex-col gap-2">
      {disabled && denied ? <Callout tone="info">{denied}</Callout> : null}
      {grants.length === 0 ? <Callout tone="warn">{emptyWarning}</Callout> : null}
      {grants.length > 0 ? (
        <div className="border-border-light overflow-x-auto rounded-lg border">
          <table className="w-full border-collapse text-sm" data-testid="access-grid">
            <caption className="sr-only">{t('com_tenant_settings_pool_grid_title')}</caption>
            <thead>
              <tr className="border-border-xheavy border-b-2">
                <th scope="col" className={HEAD}>
                  {t('com_tenant_settings_pool_grid_who')}
                </th>
                <th scope="col" className={`${HEAD} text-center`}>
                  {t('com_tenant_settings_pool_grid_all')}
                </th>
                {models.map((model) => (
                  <th key={model.id} scope="col" className={`${HEAD} text-center`}>
                    {model.label}
                  </th>
                ))}
                <th scope="col" className={HEAD}>
                  <span className="sr-only">{t('com_tenant_settings_pool_col_actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-border-light divide-y">
              {grants.map((grant) => {
                const who = nameOf(grant.who);
                const fixed = whoKind(grant.who) === 'service';
                const all = isAllModels(grant);
                return (
                  <tr key={grant.who} data-testid={`grant-${grant.who}`}>
                    <th scope="row" className="px-3 py-2 text-left font-medium break-words">
                      {who}
                      {fixed ? (
                        <span className="text-text-secondary block text-xs font-normal">
                          {t('com_tenant_settings_pool_grid_service_fixed')}
                        </span>
                      ) : null}
                    </th>
                    <Tick
                      checked={all}
                      disabled={disabled || fixed}
                      label={t('com_tenant_settings_pool_grid_cell_all', { who })}
                      onChange={() => onChange(toggleAllModels(grants, grant.who, ids))}
                    />
                    {models.map((model) => (
                      <Tick
                        key={model.id}
                        checked={grantAllows(grant, model.id)}
                        disabled={disabled || fixed}
                        label={t('com_tenant_settings_pool_grid_cell', {
                          who,
                          model: model.label,
                        })}
                        onChange={() => onChange(toggleModel(grants, grant.who, model.id, ids))}
                      />
                    ))}
                    <td className="px-1 text-right align-middle">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="text-text-secondary h-11 w-11 shrink-0"
                        disabled={disabled}
                        aria-label={t('com_tenant_settings_pool_grid_remove', { who })}
                        onClick={() => onChange(setModels(grants, grant.who, []))}
                      >
                        <Trash2 aria-hidden="true" className="h-5 w-5" />
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
      {models.length === 0 ? (
        <p className="text-text-secondary text-xs">
          {t('com_tenant_settings_pool_grid_no_models')}
        </p>
      ) : null}
      {note ? <p className="text-text-secondary text-xs">{note}</p> : null}

      <div
        role="group"
        aria-label={t('com_tenant_settings_pool_grid_add')}
        className="grid gap-3 sm:grid-cols-2"
      >
        <FormRow htmlFor={pickId} label={t('com_tenant_settings_pool_grid_add_pick')}>
          <div className="flex gap-2">
            <select
              id={pickId}
              className={SELECT}
              value={picked}
              disabled={disabled || !hasOffer}
              onChange={(e) => setPicked(e.target.value)}
            >
              <option value="">{t('com_tenant_settings_pool_grid_add_choose')}</option>
              {offeredRoles.length > 0 ? (
                <optgroup label={t('com_tenant_settings_pool_grid_add_roles')}>
                  {offeredRoles.map((who) => (
                    <option key={who} value={who}>
                      {nameOf(who)}
                    </option>
                  ))}
                </optgroup>
              ) : null}
              {offeredPeople.length > 0 ? (
                <optgroup label={t('com_tenant_settings_pool_grid_add_people')}>
                  {offeredPeople.map((who) => (
                    <option key={who} value={who}>
                      {who}
                    </option>
                  ))}
                </optgroup>
              ) : null}
              {offeredServices.length > 0 ? (
                <optgroup label={t('com_tenant_settings_pool_grid_add_services')}>
                  {offeredServices.map((who) => (
                    <option key={who} value={who}>
                      {nameOf(who)}
                    </option>
                  ))}
                </optgroup>
              ) : null}
            </select>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={disabled || picked === ''}
              aria-label={t('com_tenant_settings_pool_grid_add_chosen')}
              onClick={() => {
                add(picked);
                setPicked('');
              }}
            >
              {t('com_ui_accounts_give_add')}
            </Button>
          </div>
        </FormRow>
        <FormRow htmlFor={addressId} label={t('com_ui_accounts_give_add_label')}>
          <div className="flex gap-2">
            <Input
              id={addressId}
              className={CONTROL}
              type="email"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={typed}
              disabled={disabled}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  if (addable) {
                    add(address);
                    setTyped('');
                  }
                }
              }}
            />
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={disabled || !addable}
              onClick={() => {
                add(address);
                setTyped('');
              }}
            >
              {t('com_ui_accounts_give_add')}
            </Button>
          </div>
        </FormRow>
      </div>
    </div>
  );
}
