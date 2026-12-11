import i18n from 'i18next';
import { currencyDigits, formatCompact, formatMoney, isCurrencyCode } from '../format';
import { normalizeTokenCount } from './types';

/** A token count in compact notation for the reader's language (1,2 mila, 32K), without a trailing `.0`. */
export function formatTokens(count: number): string {
  const formatted = formatCompact(normalizeTokenCount(count), i18n.language);
  return formatted.replace(/\.0(?=[A-Za-z]|$)/, '');
}

/** Display currency for the context cost. `rate` is a static USD to local
 *  multiplier (no live FX); `code` is an ISO-4217 currency for Intl formatting. */
export interface CurrencyConfig {
  code: string;
  rate: number;
}

const DEFAULT_CURRENCY: CurrencyConfig = { code: 'USD', rate: 1 };

const money = (amount: number, code: string, minDigits: number, maxDigits: number): string =>
  formatMoney(amount, code, i18n.language, {
    minimumFractionDigits: minDigits,
    maximumFractionDigits: maxDigits,
  });

export function formatCost(usd: number, currency: CurrencyConfig = DEFAULT_CURRENCY): string {
  /** Resolve to a safe (code, rate): an unsupported code falls back to USD AND
   *  rate 1 (never present a converted amount under the wrong symbol). A
   *  non-finite/negative rate (e.g. a partial admin override that set `code`
   *  before `rate`) falls back to 1 so a cost never renders as `NaN`. */
  let code = DEFAULT_CURRENCY.code;
  let rate = 1;
  if (isCurrencyCode(currency?.code)) {
    code = currency.code.toUpperCase();
    const candidate: number = currency.rate;
    rate = Number.isFinite(candidate) && candidate > 0 ? candidate : 1;
  }
  const base = currencyDigits(code);

  const amount = (Number.isFinite(usd) && usd > 0 ? usd : 0) * rate;
  /** The currency's own minor unit: USD/EUR: 0.01, JPY: 1, KWD: 0.001. */
  const smallest = Math.pow(10, -base);

  if (amount <= 0) {
    return money(0, code, base, base);
  }
  if (amount < smallest) {
    return `<${money(smallest, code, base, base)}`;
  }
  if (amount < 1 && base > 0) {
    /** Extra precision for sub-unit costs; trailing zeros trim to the currency's
     *  own scale (min = base). */
    return money(amount, code, base, base + 2);
  }
  return money(amount, code, base, base);
}
