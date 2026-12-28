import { shortAddress } from '~/utils/remoteImage';
import { cn } from '~/utils';

/** The whole address a press would request, cut in the middle: it is what could leak, so it is read before pressing. */
export default function Address({
  href,
  id,
  className,
}: {
  href: string;
  id?: string;
  className?: string;
}) {
  return (
    <span
      id={id}
      dir="ltr"
      title={href}
      className={cn('text-2xs block max-w-full font-mono [overflow-wrap:anywhere]', className)}
    >
      {shortAddress(href)}
    </span>
  );
}
