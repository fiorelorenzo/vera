import { useState } from 'react';
import { Button } from '@librechat/client';
import {
  ACCOUNT_KINDS,
  WHATSAPP_NUMBERS,
  audienceBases,
  holding,
  permissionEdits,
  whatsappUsed,
} from './accounts';
import type { AccountKind, Wanted } from './accounts';
import type { Staged } from '../ops';
import type { Path } from '../types';
import { Segmented, ToggleChip } from '../Choices';
import { Fold } from '../connectors/Fold';
import { Block } from '../ui';
import { useLocalize } from '~/hooks';
import i18n from '~/locales/i18n';

type Audience = {
  /** On its chip. */
  label: string;
  /** In the sentence of the closed row. */
  words: string;
  base: Path;
};

type Who = 'admins' | 'everybody' | 'some';

/**
 * "What people may connect": the permission of each kind of one's own account, one row each, closed on who holds it and opened to
 * the choice: administrators only, everybody, or some of them (those in no role, or a role). One press gives everything to everybody.
 * The permissions are grants of those blocks, so there is nothing here the file says elsewhere.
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
  const audiences: Audience[] = audienceBases(config).map((base) =>
    base[0] === 'roles'
      ? {
          base,
          label: String(config.roles[base[1] as number].name),
          words: String(config.roles[base[1] as number].name),
        }
      : {
          base,
          label: t('com_tenant_settings_accounts_no_role'),
          words: t('com_tenant_settings_accounts_no_role_words'),
        },
  );
  const give = (wanted: Wanted) =>
    permissionEdits(config, staged, wanted).forEach(([path, value]) => onChange(path, value));
  const all = ACCOUNT_KINDS.every((kind) =>
    audiences.every((audience) => holding(config, staged, audience.base, kind) !== null),
  );

  return (
    <Block
      title={t('com_tenant_settings_accounts_title')}
      help={t('com_tenant_settings_accounts_help')}
    >
      <Button
        type="button"
        variant="secondary"
        className="mb-3 min-h-11"
        disabled={!canManage || all}
        onClick={() =>
          give(Object.fromEntries(ACCOUNT_KINDS.map((kind) => [kind, () => true])) as Wanted)
        }
      >
        {t('com_tenant_settings_accounts_give_all')}
      </Button>
      <div className="border-border-light divide-border-light divide-y rounded-lg border">
        {ACCOUNT_KINDS.map((kind) => (
          <KindRow
            key={kind}
            kind={kind}
            audiences={audiences}
            held={audiences.map((audience) => holding(config, staged, audience.base, kind))}
            help={
              kind === 'whatsapp'
                ? t('com_tenant_settings_accounts_whatsapp_used', {
                    0: String(whatsappUsed(config)),
                    1: String(WHATSAPP_NUMBERS),
                  })
                : undefined
            }
            canManage={canManage}
            onGive={(wanted) => give({ [kind]: wanted })}
          />
        ))}
      </div>
      <p className="text-text-secondary mt-2 text-sm">{t('com_tenant_settings_accounts_custom')}</p>
    </Block>
  );
}

function KindRow({
  kind,
  audiences,
  held,
  help,
  canManage,
  onGive,
}: {
  kind: AccountKind;
  audiences: Audience[];
  /** How each of `audiences` holds the kind. */
  held: Array<'own' | 'other' | null>;
  help?: string;
  canManage: boolean;
  onGive: (wanted: (audience: number) => boolean) => void;
}) {
  const t = useLocalize();
  /** "Some" was picked: the chips stay to pick from, whatever they add up to. */
  const [picking, setPicking] = useState(false);
  const holders = audiences.filter((_, i) => held[i] !== null);
  const whole = (): Who => {
    if (holders.length === 0) {
      return 'admins';
    }
    return holders.length === audiences.length ? 'everybody' : 'some';
  };
  const who: Who = picking ? 'some' : whole();
  const summary = () => {
    if (holders.length === 0) {
      return t('com_tenant_settings_accounts_admins');
    }
    if (holders.length === audiences.length) {
      return t('com_tenant_settings_accounts_everybody');
    }
    return new Intl.ListFormat(i18n.language).format(holders.map((audience) => audience.words));
  };

  return (
    <Fold
      title={t(`com_tenant_settings_accounts_${kind}` as const)}
      help={help}
      value={summary()}
      className="mt-0 rounded-none border-0"
    >
      <p className="text-text-secondary pt-3 pb-2 text-sm">
        {t('com_tenant_settings_accounts_who')}
      </p>
      {/* Its own box, without the row's padding: the control stacks its choices by the width of its parent. */}
      <div>
        <Segmented
          label={t('com_tenant_settings_accounts_who')}
          options={[
            { value: 'admins', label: t('com_tenant_settings_accounts_admins') },
            { value: 'everybody', label: t('com_tenant_settings_accounts_everybody') },
            { value: 'some', label: t('com_tenant_settings_accounts_some') },
          ]}
          value={who}
          disabled={!canManage}
          onChange={(next) => {
            setPicking(next === 'some');
            if (next !== 'some') {
              onGive(() => next === 'everybody');
            }
          }}
        />
      </div>
      {who === 'some' ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {audiences.map((audience, i) => (
            <ToggleChip
              key={audience.base.join('.')}
              label={audience.label}
              checked={held[i] !== null}
              disabled={!canManage || held[i] === 'other'}
              onChange={(on) => {
                setPicking(true);
                onGive((each) => (each === i ? on : held[each] !== null));
              }}
            />
          ))}
        </div>
      ) : null}
      {held.includes('other') ? (
        <p className="text-text-secondary mt-2 text-sm">
          {t('com_tenant_settings_accounts_anyway')}
        </p>
      ) : null}
    </Fold>
  );
}
