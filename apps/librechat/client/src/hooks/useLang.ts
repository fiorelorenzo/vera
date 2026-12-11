import { useTranslation } from 'react-i18next';

/** The language the person reads the head in: what every date, number and amount is written in (`~/utils/format`). */
export default function useLang(): string | undefined {
  const { i18n } = useTranslation();
  return i18n?.language;
}
