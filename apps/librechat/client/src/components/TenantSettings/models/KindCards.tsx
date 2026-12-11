import { useId } from 'react';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { ServiceMark } from '../accounts/ServiceMark';
import { KIND_OPTIONS, hasKey } from './kinds';
import type { KindOption } from './kinds';
import { KIND_HELP, KIND_ICON, KIND_NAME, SERVICE_HELP, SERVICE_NAME } from './kindUi';
import { kindBlock } from './ops';

const BLOCK_TEXT = {
  present: 'com_tenant_settings_models_kind_present',
  shared: 'com_tenant_settings_models_kind_shared',
} as const;

const PLAN_TEXT = {
  down: 'com_tenant_settings_adddialog_plan_down',
  off: 'com_tenant_settings_adddialog_plan_off',
} as const;

/** The two plans first, then the keys, each group in the order `KIND_OPTIONS` has. */
const ORDERED: readonly KindOption[] = [
  ...KIND_OPTIONS.filter((option) => option.service),
  ...KIND_OPTIONS.filter((option) => !option.service),
];

const FOCUS =
  'peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:-outline-offset-2 peer-focus-visible:outline-text-primary';

/** Where the subscription proxy is, as the add flow needs it: plan cards are offered only when it is up. */
export type ProxyOffer = 'up' | 'down' | 'off' | 'absent';

/**
 * What to connect, as cards (never a drop-down): the Claude plan and the ChatGPT plan first, then the keys. A plan can be added again
 * (several accounts are the point), so no plan card says "already added"; it is disabled only when the proxy that signs in to it is not
 * answering or not turned on, and it is not drawn at all where the head has no proxy. A key kind that cannot be added now is drawn
 * disabled and says why in words: already there, sharing a connection with a provider that is, waiting for the other edits to be saved
 * (a key is sent at once), or needing the permission to manage keys.
 */
export function KindCards({
  providers,
  value,
  proxy,
  blocked,
  canKeys,
  onChange,
}: {
  providers: Array<Record<string, any>>;
  value: KindOption | null;
  proxy: ProxyOffer;
  /** Unsaved edits are waiting: a key and a new provider would move the revision under them. */
  blocked: boolean;
  canKeys: boolean;
  onChange: (option: KindOption) => void;
}) {
  const t = useLocalize();
  const name = useId();
  return (
    <div
      role="radiogroup"
      aria-label={t('com_tenant_settings_adddialog_pick_legend')}
      className="grid gap-2 sm:grid-cols-2"
    >
      {ORDERED.map((option) => {
        const { kind, service } = option;
        if (service && proxy === 'absent') return null;
        let reason: string | null = null;
        if (service) {
          if (proxy === 'down' || proxy === 'off') reason = t(PLAN_TEXT[proxy]);
        } else {
          const block = kindBlock(kind, providers);
          if (block) reason = t(BLOCK_TEXT[block]);
          else if (blocked) reason = t('com_tenant_settings_models_staged_block');
          else if (hasKey(kind) && !canKeys) reason = t('com_tenant_settings_models_need_keys');
        }
        const Icon = KIND_ICON[kind];
        const key = service ? `${kind}:${service}` : kind;
        const checked = value?.kind === kind && (value.service ?? null) === (service ?? null);
        return (
          <label
            key={key}
            className={cn(
              'relative flex',
              reason ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
            )}
          >
            <input
              type="radio"
              name={name}
              value={key}
              className="peer sr-only"
              checked={checked}
              disabled={reason !== null}
              onChange={() => onChange(option)}
            />
            <span
              className={cn(
                'border-border-light flex min-h-11 w-full items-start gap-3 rounded-lg border p-3 text-sm',
                'hover:bg-surface-hover peer-checked:border-text-primary peer-checked:bg-surface-tertiary',
                'motion-safe:transition-colors motion-safe:duration-150',
                FOCUS,
              )}
            >
              {service ? (
                <ServiceMark service={service} />
              ) : (
                <Icon aria-hidden="true" className="text-text-secondary mt-0.5 h-5 w-5 shrink-0" />
              )}
              <span className="min-w-0">
                <span className="block font-medium">
                  {t(service ? SERVICE_NAME[service] : KIND_NAME[kind])}
                </span>
                <span className="text-text-secondary block text-xs">
                  {t(service ? SERVICE_HELP[service] : KIND_HELP[kind])}
                </span>
                {reason ? <span className="mt-1 block text-xs font-medium">{reason}</span> : null}
              </span>
            </span>
          </label>
        );
      })}
    </div>
  );
}
