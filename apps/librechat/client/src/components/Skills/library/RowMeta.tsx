import { useLocalize } from '~/hooks';
import type { Origin, Reach } from './model';
import { useLibraryState } from './api';
import { useDirectory } from './directory';
import { originTag, reachWords } from './words';

/** Neutral by design: where a skill comes from is not a state, so the tag carries no hue. */
export const TAG = 'rounded-md bg-surface-tertiary px-1.5 py-0.5 text-xs text-text-secondary';

/** What a row of the list says under its name: the origin as a tag, and where the skill arrives in words. */
export function RowMeta({ origin, reach }: { origin: Origin; reach: Reach }) {
  const localize = useLocalize();
  const directory = useDirectory();
  const { state } = useLibraryState();
  // While the library is read, and when it did not answer, nothing is said of where a skill comes from or goes: no value is made up.
  if (state === 'loading' || state === 'unreachable') {
    return null;
  }
  return (
    <span className="flex min-w-0 flex-col items-start gap-1">
      <span className={TAG}>{originTag(localize, origin)}</span>
      {directory.ready ? (
        <span className="text-text-secondary text-xs">
          {reachWords(localize, reach, directory)}
        </span>
      ) : null}
    </span>
  );
}
