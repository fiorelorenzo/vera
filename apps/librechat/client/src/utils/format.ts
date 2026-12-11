/** TENANT-ONLY: the one place the head writes a date, a time, a number or an amount lives in `@librechat/chat` (`core/format.ts`), where the message timestamps use it too. */
export {
  toDate,
  formatTime,
  formatDay,
  formatMonth,
  formatWhen,
  formatAgo,
  formatNumber,
  formatIn,
  formatMoney,
  formatPercent,
  formatUsd,
  formatCompact,
  formatSize,
  formatWeekday,
  formatCalendarDay,
  isCurrencyCode,
  currencyDigits,
} from '@librechat/chat';
export type { DateInput } from '@librechat/chat';
