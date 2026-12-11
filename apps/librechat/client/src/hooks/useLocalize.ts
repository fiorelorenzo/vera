import { useCallback } from 'react';
import { TOptions } from 'i18next';
import { useTranslation } from 'react-i18next';
import translationEn from '~/locales/en/translation.json';

type TranslationKey = keyof typeof translationEn;
/** A plural family's base key; i18next picks the locale's `_one`, `_other`, `_few`... form from `count`. */
type PluralBaseKey<K> = K extends `${infer Base}_other` ? Base : never;

export type TranslationKeys = TranslationKey | PluralBaseKey<TranslationKey>;

export default function useLocalize(): (phraseKey: TranslationKeys, options?: TOptions) => string {
  const { t } = useTranslation();

  return useCallback(
    /** `t` types its keys from the English table with each plural family folded to its base, and its result as the
     *  detailed form once a key is untyped; ours are checked by `TranslationKeys` and always a string. */
    (phraseKey: TranslationKeys, options?: TOptions) =>
      (t as unknown as (key: string, options?: TOptions) => string)(phraseKey, options),
    [t],
  );
}
