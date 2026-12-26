import { ACCOUNT_KINDS, refusedTo, withKind } from './accounts';
import { currentValue, valueAt } from '../ops';
import type { Staged } from '../ops';
import type { Path } from '../types';
import { ToggleChip } from '../Choices';
import { Block, card } from '../ui';
import { useLocalize } from '~/hooks';

/**
 * "What people may connect": one line for each kind of account, and who may not connect it: everybody, those in no role, or a role.
 * Everything is allowed until it is pressed. Administrators are never limited, so their role has no chip.
 */
export function AccountsBlock({
  config,
  staged,
  canManage,
  onChange,
}: {
  config: Record<string, any>;
  staged: Staged;
  canManage: boolean;
  onChange: (path: Path, value: unknown) => void;
}) {
  const t = useLocalize();
  const roles: Array<Record<string, any>> = Array.isArray(config.roles) ? config.roles : [];
  const everybodyPath: Path = ['access', 'notAllowed'];
  const listed = currentValue(config, staged, everybodyPath);
  const everybody = Array.isArray(listed) ? listed.map(String) : [];
  const audiences = [
    {
      key: 'member',
      label: t('com_tenant_settings_accounts_no_role'),
      base: ['access', 'member'] as Path,
    },
    ...roles.flatMap((role, i) =>
      role.admin === true
        ? []
        : [{ key: `role-${i}`, label: String(role.name), base: ['roles', i] as Path }],
    ),
  ].map((audience) => ({ ...audience, refused: refusedTo(config, staged, audience.base) }));

  /**
   * Stages a list. An empty one where the file never had the key is no change, except for a role with a `grants` list: there the key is
   * what says the role is no longer judged by it.
   */
  const write = (path: Path, next: string[], kept: boolean) =>
    onChange(
      path,
      next.length === 0 && !kept && valueAt(config, path) === undefined ? undefined : next,
    );

  return (
    <Block
      title={t('com_tenant_settings_accounts_title')}
      help={t('com_tenant_settings_accounts_help')}
    >
      <div className={card}>
        {ACCOUNT_KINDS.map((kind) => (
          <fieldset key={kind} className="py-3" disabled={!canManage}>
            <legend className="float-left mb-1.5 w-full text-sm font-medium">
              {t(`com_tenant_settings_accounts_${kind}` as const)}
            </legend>
            <div className="clear-left flex flex-wrap items-center gap-2">
              <span className="text-text-secondary w-full text-xs sm:w-auto">
                {t('com_tenant_settings_accounts_not_for')}
              </span>
              <ToggleChip
                label={t('com_tenant_settings_accounts_everybody')}
                checked={everybody.includes(kind)}
                disabled={!canManage}
                onChange={(refused) =>
                  write(everybodyPath, withKind(everybody, kind, refused), false)
                }
              />
              {audiences.map((audience) => (
                <ToggleChip
                  key={audience.key}
                  label={audience.label}
                  checked={everybody.includes(kind) || audience.refused.includes(kind)}
                  disabled={!canManage || everybody.includes(kind)}
                  onChange={(refused) =>
                    write(
                      [...audience.base, 'notAllowed'],
                      withKind(audience.refused, kind, refused),
                      valueAt(config, [...audience.base, 'grants']) !== undefined,
                    )
                  }
                />
              ))}
            </div>
          </fieldset>
        ))}
        <p className="text-text-secondary py-3 text-sm">
          {t('com_tenant_settings_accounts_custom')}
        </p>
      </div>
    </Block>
  );
}
