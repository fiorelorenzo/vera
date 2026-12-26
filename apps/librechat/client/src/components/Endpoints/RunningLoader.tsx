import { Spinner } from '@librechat/client';

/**
 * A running row whose icon is not the live face shows this in the icon's own box, in place of the icon, so the row has one activity
 * signal and the title does not move (`docs/develop/decisions.md`, 2026-12-14).
 */
export default function RunningLoader() {
  return (
    <span
      data-testid="running-loader"
      className="flex size-full items-center justify-center"
      aria-hidden="true"
    >
      <Spinner className="size-full" />
    </span>
  );
}
