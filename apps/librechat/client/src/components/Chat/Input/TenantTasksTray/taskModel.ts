/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The rules of a coding agent's panel that have nothing to do with React (LOR-597, LOR-716): how an option is
 * drawn, how long a run has been going, and how a time and a run's usage read. Kept pure so each is a unit test,
 * not a render. (The order and the counts of the agents of a conversation are in `~/hooks/useTenantRuns`,
 * `groupRuns`.)
 */
import type { TenantRun } from '~/hooks/useTenantRuns';
import { formatMoney, formatNumber } from '~/utils/format';

/** `4 min`, `35 s`, `1 h 12 min`: units that read the same in English and Italian, so no locale
 * key. Never negative: a clock a little ahead of the server's reads as zero. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) {
    return `${total} s`;
  }
  const minutes = Math.floor(total / 60);
  if (minutes < 60) {
    return `${minutes} min`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** What the row says about time: how long it has been going, or how long it ran. */
export function taskDuration(run: TenantRun, now: number): string | null {
  const start = Date.parse(run.startedAt ?? '');
  if (Number.isNaN(start)) {
    return null;
  }
  if (isEnded(run)) {
    // An ended run with no end time (a stale one) has no duration to claim: measuring it to `now`
    // would grow it for ever.
    const end = Date.parse(run.endedAt ?? '');
    return Number.isNaN(end) ? null : formatElapsed(end - start);
  }
  return formatElapsed(now - start);
}

export function isEnded(run: Pick<TenantRun, 'status'>): boolean {
  return run.status === 'finished' || run.status === 'failed' || run.status === 'stopped';
}

// How an option is drawn: the rule the retired decision page used (LOR-590). A recognised yes is the green submit, a recognised no an outlined red, anything else
// neutral, so a label nobody classified never looks pre-approved. Words end at a space or
// punctuation, not at `\b`, which stops before an accented letter ("Sì").
const END = '(?=$|[\\s,.;:!?])';
const YES = new RegExp(
  `^\\s*(s[iì]|yes|approve|allow|ok|okay|confirm|conferma|procedi|go ahead)${END}`,
  'i',
);
const REFUSAL = new RegExp(
  `^\\s*(no|non|deny|decline|reject|refuse|cancel|stop|abort|rifiuta|nega|annulla|ferma)${END}`,
  'i',
);

export type OptionTone = 'yes' | 'no' | 'choice';

export function optionTone(label: string): OptionTone {
  if (YES.test(label)) {
    return 'yes';
  }
  return REFUSAL.test(label) ? 'no' : 'choice';
}

/**
 * `used` of `size` context tokens and the dollars so far, in the reader's own number format: `60.605 / 1.000.000 · 0,48 $`
 * in Italian, `60,605 / 1,000,000 · $0.48` in English. A part the agent did not report is left out.
 */
export function formatUsage(
  usage: { used?: number | null; size?: number | null; costUsd?: number | null },
  locale: string,
): string {
  const parts: string[] = [];
  if (usage.used != null) {
    parts.push(
      usage.size != null
        ? `${formatNumber(usage.used, locale)} / ${formatNumber(usage.size, locale)}`
        : formatNumber(usage.used, locale),
    );
  }
  if (usage.costUsd != null) {
    parts.push(formatMoney(usage.costUsd, 'USD', locale, { currencyDisplay: 'narrowSymbol' }));
  }
  return parts.join(' · ');
}

/** A subject worth its own "Objective" block under the row: one the row's two-line title may cut short.
 * Short titles are already whole in the row, so repeating them would only add noise. */
const LONG_SUBJECT_CHARS = 80;

export function hasLongSubject(subject: string): boolean {
  return subject.length > LONG_SUBJECT_CHARS || subject.includes('\n');
}
