import { cn, useLanguage } from '@librechat/client';
import type { ReactElement } from 'react';
import { useMessagesHost } from '../../react/messages/host';
import { getMessageTimestamp } from './time';
import useTimeTick from '../../react/tick';

type Timestamp = NonNullable<ReturnType<typeof getMessageTimestamp>>;

function TimestampText({
  timestamp,
  className,
  revealOnHover = true,
}: {
  timestamp: Timestamp;
  className?: string;
  revealOnHover?: boolean;
}) {
  return (
    <time
      dateTime={timestamp.iso}
      title={timestamp.exact}
      className={cn(
        'message-timestamp text-text-secondary text-xs font-normal',
        revealOnHover &&
          'duration-theme-normal ms-2 transition-opacity ease-out motion-reduce:transition-none',
        className,
      )}
    >
      {timestamp.absolute}
    </time>
  );
}

/** Only recent timestamps subscribe to the shared minute ticker, so the
 * per-minute sweep re-renders a handful of rows instead of every message. */
function RecentTimestamp({
  value,
  language,
  hour12,
  className,
  revealOnHover,
}: {
  value?: string | null;
  language: string;
  hour12: boolean | undefined;
  className?: string;
  revealOnHover?: boolean;
}) {
  useTimeTick();
  const timestamp = getMessageTimestamp(value, language, hour12);

  if (!timestamp) {
    return null;
  }

  return (
    <TimestampText timestamp={timestamp} className={className} revealOnHover={revealOnHover} />
  );
}

/**
 * Inline message timestamp shown next to the author name in the message header.
 * On hover-capable pointers it reveals on row hover/focus; on touch and other
 * non-hover devices it stays visible. Every message reads in the one format
 * of the head ("oggi 14:32", "ieri 09:10", "2 nov"), never as an age; the exact
 * day and time are the tooltip. Recent ones still follow the minute ticker, so
 * "oggi" turns into "ieri" at midnight.
 */
export default function MessageTimestamp({
  value,
  className,
  revealOnHover,
}: {
  value?: string | null;
  className?: string;
  revealOnHover?: boolean;
}): ReactElement | null {
  const language = useLanguage();
  const hour12 = useMessagesHost().useHour12();
  const timestamp = getMessageTimestamp(value, language, hour12);

  if (!timestamp) {
    return null;
  }

  if (timestamp.isRecent) {
    return (
      <RecentTimestamp
        value={value}
        language={language}
        hour12={hour12}
        className={className}
        revealOnHover={revealOnHover}
      />
    );
  }

  return (
    <TimestampText timestamp={timestamp} className={className} revealOnHover={revealOnHover} />
  );
}
