import { CircleCheck, CirclePause, KeyRound, OctagonAlert, RotateCw, Trash2 } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Button } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { SERVICE_NAME } from '../models/kindUi';
import { useHolderName } from '../models/uses';
import { LimitBar } from '../usage/UsageWindows';
import { ServiceMark } from './ServiceMark';
import { ACCOUNT_ALERTS, accountName, holdersText } from './ops';
import type { Account, AccountState } from './types';

/** A state is a colour, an icon and a sentence, never one alone. */
export const STATES: Record<
  AccountState,
  { Icon: LucideIcon; text: string; label: TranslationKeys; help: TranslationKeys | null }
> = {
  ok: {
    Icon: CircleCheck,
    text: 'text-status-success',
    label: 'com_ui_accounts_state_ok',
    help: null,
  },
  expired: {
    Icon: KeyRound,
    text: 'text-status-warning',
    label: 'com_ui_accounts_state_expired',
    help: 'com_ui_accounts_state_expired_help',
  },
  disabled: {
    Icon: CirclePause,
    text: 'text-text-secondary',
    label: 'com_ui_accounts_state_disabled',
    help: 'com_ui_accounts_state_disabled_help',
  },
  error: {
    Icon: OctagonAlert,
    text: 'text-status-error',
    label: 'com_ui_accounts_state_error',
    help: 'com_ui_accounts_state_error_help',
  },
};

type Props = {
  account: Account;
  lang?: string;
  /** Show who connected this account: an administrator sees everyone's. */
  showOwner: boolean;
  onRemove: (account: Account) => void;
  /** An expired account is signed in again from the same plan. */
  onSignInAgain: (account: Account) => void;
};

/**
 * One plan account: its plan and name, whether it works (colour, icon and words), whose it is, the 5-hour and weekly windows as bars with
 * when they reset, and the actions that belong to it.
 */
export function AccountRow({ account, lang, showOwner, onRemove, onSignInAgain }: Props) {
  const t = useLocalize();
  const nameOfHolder = useHolderName();
  const state = STATES[account.state];
  const name = accountName(account);
  const detail = account.email && account.email !== name ? account.email : null;
  const held = holdersText(account, nameOfHolder);
  let whose: string | null = null;
  if (account.mine) whose = t('com_ui_accounts_yours');
  else if (showOwner) {
    whose = account.owner
      ? t('com_ui_accounts_owner', { name: account.owner.name })
      : t('com_ui_accounts_unassigned');
  }
  let given: string | null = null;
  if (held?.key === 'holders') given = t('com_ui_accounts_given_to', { names: held.names ?? '' });
  else if (held?.key === 'nobody') given = t('com_ui_accounts_given_nobody');
  else if (held?.key === 'given' && !account.mine) given = t('com_ui_accounts_given_you');
  const now = Date.now();
  return (
    <li className="flex flex-col gap-3 py-4" data-testid="account-row">
      <div className="flex items-start gap-3">
        <ServiceMark service={account.service} />
        <div className="min-w-0 flex-1">
          <p className="text-text-primary text-sm font-semibold break-words">{name}</p>
          <p className="text-text-secondary text-xs break-words">
            {t(SERVICE_NAME[account.service])}
            {detail ? ` · ${detail}` : ''}
          </p>
          {whose ? (
            <p
              className={cn(
                'text-xs',
                account.owner || account.mine
                  ? 'text-text-secondary'
                  : 'text-status-warning font-medium',
              )}
            >
              {whose}
            </p>
          ) : null}
          {given ? (
            <p
              className={cn(
                'text-xs break-words',
                held?.key === 'nobody' ? 'text-status-warning font-medium' : 'text-text-secondary',
              )}
            >
              {given}
            </p>
          ) : null}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="text-text-secondary -mr-2 h-11 w-11 shrink-0"
          aria-label={t('com_ui_accounts_remove_named', { name })}
          onClick={() => onRemove(account)}
        >
          <Trash2 aria-hidden="true" className="h-5 w-5" />
        </Button>
      </div>
      <p className={cn('flex items-start gap-1.5 text-sm', state.text)}>
        <state.Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <span>
          <span className="font-medium">{t(state.label)}</span>
          {state.help ? <span className="text-text-secondary"> · {t(state.help)}</span> : null}
        </span>
      </p>
      {account.state === 'ok' && account.windows.length > 0 ? (
        <ul className="divide-border-light bg-surface-secondary divide-y rounded-lg px-3">
          {account.windows.map((window) => (
            <LimitBar
              key={window.id}
              limit={{
                id: window.id,
                usedFraction: window.utilization,
                resetsAt: window.resetsAt,
              }}
              alerts={[...ACCOUNT_ALERTS]}
              lang={lang}
              now={now}
            />
          ))}
        </ul>
      ) : null}
      {account.state === 'ok' && account.windows.length === 0 ? (
        <p className="text-text-secondary text-xs">{t('com_ui_accounts_no_windows')}</p>
      ) : null}
      {account.state === 'expired' || account.state === 'error' ? (
        <div>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => onSignInAgain(account)}
          >
            <RotateCw aria-hidden="true" className="mr-2 h-4 w-4" />
            {t('com_ui_accounts_sign_in_again')}
          </Button>
        </div>
      ) : null}
    </li>
  );
}
