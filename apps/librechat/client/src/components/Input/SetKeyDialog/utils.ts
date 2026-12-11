import type { TOptions } from 'i18next';
import type { TranslationKeys } from '~/hooks';
import { formatWhen } from '~/utils/format';

type Localize = (phraseKey: TranslationKeys, options?: TOptions) => string;

export function formatKeyExpiryLabel(
  localize: Localize,
  expiry: string,
  lang: string | undefined,
  hour12?: boolean,
): string {
  const formattedExpiry = formatWhen(expiry, lang, { hour12 });
  const localizedLabel = localize('com_endpoint_config_key_encryption', {
    0: formattedExpiry,
  });

  return localizedLabel.includes(formattedExpiry)
    ? localizedLabel
    : `${localizedLabel} ${formattedExpiry}`;
}
