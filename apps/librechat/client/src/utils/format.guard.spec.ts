import fs from 'fs';
import path from 'path';

/**
 * LOR-1037: a date, a number or an amount is written by `utils/format.ts` and nowhere else, so one kind of value has one
 * format. A product file that builds its own `Intl` formatter or calls `toLocale*String` is a fifth way to write the same date.
 * The files below are the ones that need `Intl` for something that is not the person's display of a value, each with why.
 */
const ALLOWED: Record<string, string> = {
  'utils/format.ts': 'the helper itself',
  'utils/clock.ts': 'asks the runtime which locale and clock convention it has; writes no value',
  'components/Chat/Trace/format.ts':
    'unit durations ("1.2s") and a clock with seconds for the trace ledger',
  'components/Schedules/cadence.ts':
    "writes a run in the schedule's own IANA zone and lists the zones",
  'components/Schedules/ScheduleFormPanel.tsx':
    "asks whether the browser knows the tenant's time zone",
  'utils/convos.ts': 'the month that groups a conversation, a key and not a display',
};

const SRC = path.resolve(__dirname, '..');
const BANNED = [
  /toLocale(Date|Time)?String\(/,
  /new Intl\.(DateTimeFormat|NumberFormat|RelativeTimeFormat)\(/,
  /import \{[^}]*\b(format|formatDistance\w*|formatRelative)\b[^}]*\} from 'date-fns'/,
];

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return ['locales', '__tests__', 'node_modules'].includes(entry.name) ? [] : sources(full);
    }
    return /\.(ts|tsx)$/.test(entry.name) && !/\.(spec|test)\./.test(entry.name) ? [full] : [];
  });
}

describe('one date and number format', () => {
  it('has no product file that formats a date, a number or an amount on its own', () => {
    const offenders = sources(SRC)
      .map((file) => path.relative(SRC, file))
      .filter((rel) => ALLOWED[rel] == null)
      .filter((rel) => {
        const text = fs.readFileSync(path.join(SRC, rel), 'utf8');
        return BANNED.some((pattern) => pattern.test(text));
      });

    expect(offenders).toEqual([]);
  });

  it('keeps the allow list to files that still need it', () => {
    const stale = Object.keys(ALLOWED).filter((rel) => {
      const text = fs.readFileSync(path.join(SRC, rel), 'utf8');
      return rel !== 'utils/format.ts' && !BANNED.some((pattern) => pattern.test(text));
    });

    expect(stale).toEqual([]);
  });
});
