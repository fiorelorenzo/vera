import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { clockLocale, resolveHour12, systemLocale } from '~/utils/clock';
import { clockFormatAtom } from '~/store/clockFormat';

/** Resolves the "Clock format" setting to a concrete `hour12` boolean. The
 *  'system' branch reads the RUNTIME locale rather than `i18n.language`, which is
 *  normalized to a translation bundle and no longer carries the region the
 *  convention depends on (see `systemLocale`), unless the person reads the app in another language than the browser's (`clockLocale`). */
export default function useClockFormat(): boolean {
  const preference = useAtomValue(clockFormatAtom);
  const { i18n } = useTranslation();
  const language = i18n?.language;
  return useMemo(
    () => resolveHour12(preference, clockLocale(systemLocale(), language)),
    [preference, language],
  );
}
