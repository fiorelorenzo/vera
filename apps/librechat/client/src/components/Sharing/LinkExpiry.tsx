/**
 * TENANT-ONLY. When a shared link (to a chat or to a page) stops opening, and the two things its owner can do about it: renew
 * it, or remove its end. An expired link is kept, so renewing it opens the same address again.
 */
import { Button } from '@librechat/client';
import useLang from '~/hooks/useLang';
import { useLocalize } from '~/hooks';
import { formatDay } from '~/utils';

const DAY_MS = 24 * 60 * 60 * 1000;

export default function LinkExpiry({
  until,
  pageUntil,
  days,
  busy = false,
  removable = true,
  onChange,
  testId,
}: {
  /** The link's own end; absent for one with none. */
  until?: string | null;
  /** When the page behind the link goes by itself, which ends the link too. */
  pageUntil?: string | null;
  /** The lifetime a renewal gives. */
  days: number;
  busy?: boolean;
  /** False for a link that always has an end (a chat anyone can open). */
  removable?: boolean;
  /** `true` renews, `false` removes the end. */
  onChange: (expires: boolean) => void;
  testId: string;
}) {
  const localize = useLocalize();
  const lang = useLang();
  const ends = until != null;
  /* The page's own retention ends the link with it, and no renewal of the link moves that date. */
  const pageFirst =
    until == null || (pageUntil != null && Date.parse(pageUntil) < Date.parse(until));
  const fixed = pageUntil != null && Date.parse(pageUntil) <= Date.now() + days * DAY_MS;
  let line = localize('com_link_expiry_none');
  if (until != null && Date.parse(until) <= Date.now()) {
    line = localize('com_link_expiry_past', { date: formatDay(until, lang) });
  } else if (pageUntil != null && pageFirst) {
    line = localize(ends ? 'com_link_expiry_page' : 'com_link_expiry_page_only', {
      date: formatDay(pageUntil, lang),
    });
  } else if (until != null) {
    line = localize('com_link_expiry_on', { date: formatDay(until, lang) });
  }
  return (
    <div className="flex flex-col items-start gap-2">
      <p data-testid={testId} className="text-text-secondary text-xs">
        {line}
      </p>
      {fixed && (
        <p data-testid={`${testId}-fixed`} className="text-text-secondary text-xs">
          {localize('com_link_expiry_page_fixed')}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => onChange(true)}
        >
          {localize(ends ? 'com_link_expiry_renew' : 'com_link_expiry_set', { days })}
        </Button>
        {ends && removable && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => onChange(false)}
          >
            {localize('com_link_expiry_remove')}
          </Button>
        )}
      </div>
    </div>
  );
}
