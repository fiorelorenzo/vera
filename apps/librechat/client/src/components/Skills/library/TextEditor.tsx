import { useCallback, useId, useRef, useState } from 'react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import SkillMarkdownRenderer from '../display/SkillMarkdownRenderer';
import { Callout } from '~/components/TenantSettings/ui';
import { problemText } from '~/components/TenantSettings/useTenantSettings';
import type { Directory } from './directory';
import { HistoryList } from './HistoryList';
import { useHistory, useSaveText } from './api';
/** The editor takes focus as it opens, since the person just asked for it. */
const focusOnOpen = (node: HTMLTextAreaElement | null) => node?.focus();

/** How many of a text's changes are listed. */
const HISTORY_ROWS = 10;

/**
 * One always-on text: a rules file or a machine's notes, shown formatted, with Edit opening the editor, and its history under it. What the person saves is what
 * every voice reads from its next answer and every coding agent from its next session (a machine's notes: the agents on that machine).
 */
export function TextEditor({
  label,
  text,
  loading,
  failed,
  canWrite,
  savePath,
  historyFile,
  directory,
  hint,
  history = true,
}: {
  /** What this text is, for the editor's name. */
  label: string;
  /** The text now in the library; undefined while it is read. */
  text: string | undefined;
  loading: boolean;
  failed: boolean;
  canWrite: boolean;
  /** The route the text is saved to under `/api/tenant/library`: `/rules/rules.md`, `/machines/<id>/notes`. */
  savePath: string;
  /** The text as the service names it, for its history: `rules/<file>.md` or `machines/<id>/notes.md`. */
  historyFile: string;
  directory: Directory;
  hint: string;
  /** False for somebody only in a team, whom the head tells no history of their files. */
  history?: boolean;
}) {
  const localize = useLocalize();
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [editing, setEditing] = useState(false);
  /* Save and Cancel take away the button that was pressed: focus goes back to Edit, not to the top of the page. */
  const returnTo = useRef(false);
  const focusOnReturn = useCallback((node: HTMLButtonElement | null) => {
    if (node != null && returnTo.current) {
      returnTo.current = false;
      node.focus();
    }
  }, []);
  const close = () => {
    returnTo.current = true;
    setDraft(null);
    setEditing(false);
  };
  const save = useSaveText();
  const log = useHistory({ file: historyFile, limit: HISTORY_ROWS }, history);
  const entries = log.data?.entries ?? [];

  if (loading) {
    return (
      <p role="status" className="text-text-secondary text-sm">
        {localize('com_ui_loading')}
      </p>
    );
  }
  if (failed || text === undefined) {
    return <Callout tone="error">{localize('com_skills_rules_unavailable')}</Callout>;
  }
  const value = draft ?? text;
  const dirty = draft !== null && draft !== text;

  return (
    <div className="flex flex-col gap-3">
      {editing ? (
        <>
          <label htmlFor={id} className="sr-only">
            {label}
          </label>
          <textarea
            id={id}
            value={value}
            ref={focusOnOpen}
            spellCheck={false}
            onChange={(event) => {
              setSaved(false);
              setDraft(event.target.value);
            }}
            className="border-border-medium bg-surface-secondary text-text-primary min-h-72 w-full resize-y rounded-lg border p-3 font-mono text-sm"
          />
        </>
      ) : (
        <section
          aria-label={label}
          className="border-border-light min-w-0 rounded-lg border px-4 py-3"
        >
          <SkillMarkdownRenderer content={text} skillId="" currentFilePath="" />
        </section>
      )}
      <p className="text-text-secondary text-xs">
        {canWrite ? hint : localize('com_skills_rules_readonly')}
      </p>
      {save.isError ? (
        <Callout tone="error">
          {problemText(save.error) || localize('com_skills_rules_save_failed')}
        </Callout>
      ) : null}
      {saved && !dirty ? (
        <Callout tone="ok" role="status">
          {localize('com_skills_rules_saved')}
        </Callout>
      ) : null}
      {canWrite && !editing ? (
        <div>
          <Button
            ref={focusOnReturn}
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => {
              setSaved(false);
              setEditing(true);
            }}
          >
            {localize('com_ui_edit')}
          </Button>
        </div>
      ) : null}
      {canWrite && editing ? (
        <div className="flex gap-2">
          <Button
            type="button"
            className="min-h-11"
            disabled={!dirty || save.isLoading}
            onClick={() =>
              save.mutate(
                { path: savePath, text: value },
                {
                  onSuccess: () => {
                    setSaved(true);
                    close();
                  },
                },
              )
            }
          >
            {localize('com_ui_save')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={save.isLoading}
            onClick={() => {
              close();
              save.reset();
            }}
          >
            {localize('com_ui_cancel')}
          </Button>
        </div>
      ) : null}
      {history ? (
        <section aria-label={localize('com_skills_history_title')} className="mt-2">
          <h2 className="text-text-secondary mb-1 text-xs font-semibold tracking-wide uppercase">
            {localize('com_skills_history_title')}
          </h2>
          <HistoryList entries={entries} directory={directory} />
        </section>
      ) : null}
    </div>
  );
}
