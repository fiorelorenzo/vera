import type { TranslationKeys } from '~/hooks';

export const EXPIRY_NEVER = 'never';
export const DEFAULT_EXPIRY = '30';

export const EXPIRY_OPTIONS: { value: string; labelKey: TranslationKeys }[] = [
  { value: '7', labelKey: 'com_ui_api_key_expire_7d' },
  { value: '30', labelKey: 'com_ui_api_key_expire_30d' },
  { value: '90', labelKey: 'com_ui_api_key_expire_90d' },
  { value: '365', labelKey: 'com_ui_api_key_expire_1y' },
  { value: EXPIRY_NEVER, labelKey: 'com_ui_api_key_expire_never' },
];

/** TENANT-ONLY: the ends a key is offered while programs are under the rules of everything outside. */
export function expiryOptions(rules?: { withoutEnd: boolean }) {
  if (!rules) {
    return { options: EXPIRY_OPTIONS, initial: DEFAULT_EXPIRY };
  }
  const offered = rules.withoutEnd ? ['30', '90', '365', EXPIRY_NEVER] : ['30', '90', '365'];
  return { options: EXPIRY_OPTIONS.filter(({ value }) => offered.includes(value)), initial: '90' };
}

const MS_PER_DAY = 86400000;
const EXPIRING_THRESHOLD_DAYS = 14;

export function computeExpiresAt(option: string): string | null {
  if (option === EXPIRY_NEVER) {
    return null;
  }
  const days = Number(option);
  if (!Number.isFinite(days) || days <= 0) {
    return null;
  }
  return new Date(Date.now() + days * MS_PER_DAY).toISOString();
}

export type ExpiryStatus = { state: 'expired' } | { state: 'expiring'; days: number } | null;

export function getExpiryStatus(expiresAt?: string, now: Date = new Date()): ExpiryStatus {
  if (!expiresAt) {
    return null;
  }
  const diffMs = new Date(expiresAt).getTime() - now.getTime();
  if (diffMs <= 0) {
    return { state: 'expired' };
  }
  const days = Math.ceil(diffMs / MS_PER_DAY);
  if (days <= EXPIRING_THRESHOLD_DAYS) {
    return { state: 'expiring', days };
  }
  return null;
}
