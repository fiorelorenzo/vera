/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The avatar of a blank tab or step (`about:blank`, the new-tab page; LOR-1160): a dashed page on the neutral tile, the size of
 * the `Logo` tile it stands in for (`xs`), so a row never reads a letter mark of "Scheda vuota" as if it were a site's initials.
 */
import { cn } from '~/utils';

export default function BlankTabIcon({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-testid="browser-blank-icon"
      className={cn(
        'border-border-light bg-surface-tertiary text-text-secondary inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md border',
        className,
      )}
    >
      <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" focusable="false">
        <rect
          x="3.25"
          y="2.25"
          width="9.5"
          height="11.5"
          rx="1.75"
          stroke="currentColor"
          strokeWidth="1.25"
          strokeDasharray="2 1.75"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}
