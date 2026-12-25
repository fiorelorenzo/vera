/**
 * TENANT-ONLY. When a shared link (to a chat or to a page) stops opening, and the two things its owner can do about it: renew
 * it, or remove its end. An expired link is kept, so renewing it opens the same address again.
 */
import { Button } from '@librechat/client';
import useLang from '~/hooks/useLang';
import { useLocalize } from '~/hooks';
import { formatDay } from '~/utils';

export default function LinkExpiry({
  until,
  pageUntil,
  days,
  busy = false,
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
  /** `true` renews, `false` removes the end. */
  onChange: (expires: boolean) => void;
  testId: string;
}) {
  const localize = useLocalize();
  const lang = useLang();
  const ends = until != null;
  let line = localize('com_link_expiry_none');
  if (ends) {
    const past = Date.parse(until) <= Date.now();
    line = localize(past ? 'com_link_expiry_past' : 'com_link_expiry_on', {
      date: formatDay(until, lang),
    });
  } else if (pageUntil != null) {
    line = localize('com_link_expiry_page', { date: formatDay(pageUntil, lang) });
  }
  return (
    <div className="flex flex-col items-start gap-2">
      <p data-testid={testId} className="text-text-secondary text-xs">
        {line}
      </p>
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
        {ends && (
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
