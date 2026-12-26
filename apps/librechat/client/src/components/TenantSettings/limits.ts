import i18n from 'i18next';
import { formatWhen } from '~/utils';

/** A refusal of the Settings service for a limit, in the person's language; null for anything else (`member-limits.mjs` of the service). */
export function limitText(data?: {
  code?: string;
  /** The administrator to ask, for a slot the whole installation has used up. */
  reason?: string;
  resetAt?: string;
}): string | null {
  const admin = data?.reason;
  switch (data?.code) {
    case 'too_many_changes':
      return i18n.t('com_connections_limit_changes', {
        0: formatWhen(data.resetAt ?? '', i18n.language),
      });
    case 'whatsapp_full':
      return admin
        ? i18n.t('com_connections_limit_whatsapp', { 0: admin })
        : i18n.t('com_connections_limit_whatsapp_admin');
    case 'google_full':
      return admin
        ? i18n.t('com_connections_limit_google', { 0: admin })
        : i18n.t('com_connections_limit_google_admin');
    case 'google_yours':
      return i18n.t('com_connections_limit_google_yours');
    case 'browsers_yours':
      return i18n.t('com_connections_limit_browsers');
    default:
      return null;
  }
}
