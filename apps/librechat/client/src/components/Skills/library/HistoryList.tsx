import { useTranslation } from 'react-i18next';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { Callout } from '~/components/TenantSettings/ui';
import { problemText } from '~/components/TenantSettings/useTenantSettings';
import type { Directory } from './directory';
import { actorOf } from './model';
import type { HistoryEntry } from './model';
import { byWords, opWords } from './words';
import { formatAgo, formatWhen } from '~/utils';

/**
 * Changes of the library, newest first: when, what, who and why. With `onUndo`, each change of the person's library has "Annulla",
 * which undoes that commit with a new commit (it is itself in the list, and can be undone in its turn).
 */
export function HistoryList({
  entries,
  directory,
  onUndo,
  undoing,
  error,
}: {
  entries: HistoryEntry[];
  directory: Directory;
  /** Absent where the list only reads (a rules file's history). */
  onUndo?: (commit: string) => void;
  /** The commit being undone now, if any. */
  undoing?: string | null;
  error?: unknown;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const lang = i18n?.language ?? 'en';
  if (entries.length === 0) {
    return <p className="text-text-secondary text-sm">{localize('com_skills_history_empty')}</p>;
  }
  return (
    <div className="flex flex-col gap-2">
      {error ? (
        <Callout tone="error">
          {problemText(error) || localize('com_skills_history_undo_failed')}
        </Callout>
      ) : null}
      <ul className="divide-border-light divide-y">
        {entries.map((entry) => {
          const sentence = [
            opWords(localize, entry.op),
            byWords(localize, actorOf(entry.actor), directory),
          ]
            .filter(Boolean)
            .join(' ');
          return (
            <li key={entry.commit} className="flex items-start gap-3 py-2">
              <time
                dateTime={entry.at}
                title={formatWhen(entry.at, lang)}
                className="text-text-secondary w-24 shrink-0 pt-1 text-xs"
              >
                {formatAgo(entry.at, lang)}
              </time>
              <div className="text-text-primary min-w-0 flex-1 text-sm">
                <p className="break-words">{sentence}</p>
                {entry.why ? (
                  <p className="text-text-secondary text-xs break-words">
                    {localize('com_skills_why_quoted', { why: entry.why })}
                  </p>
                ) : null}
              </div>
              {onUndo ? (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 shrink-0"
                  disabled={undoing != null}
                  aria-label={localize('com_skills_history_undo_label', { subject: sentence })}
                  onClick={() => onUndo(entry.commit)}
                >
                  {localize('com_skills_history_undo')}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
