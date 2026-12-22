import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Download, History, Pencil, Undo2 } from 'lucide-react';
import { Button, Textarea, useToastContext, disabledInkClasses } from '@librechat/client';
import {
  useProjectPageQuery,
  useSaveProjectPage,
  useUndoProjectChange,
  downloadProjectDocument,
  useProjectPageHistoryQuery,
} from '~/data-provider';
import MarkdownLite from '~/components/Chat/Messages/Content/MarkdownLite';
import { NotificationSeverity } from '~/common';
import { Loading } from '~/components/Loading';
import { isTextPage, pageTitle } from './tree';
import { drafts } from './drafts';
import type { Draft } from './drafts';
import { useAuthContext, useLocalize } from '~/hooks';
import useWho from './useWho';
import { cn } from '~/utils';

const statusOf = (error: unknown) =>
  (error as { response?: { status?: number } } | null)?.response?.status;

/** One page: who changed it last with undo, its history, and its text, edited in place on the version it was opened at. */
export default function PageView({
  projectId,
  path,
  readOnly,
}: {
  projectId: string;
  path: string;
  /** The project is shared with the person to read. */
  readOnly?: boolean;
}) {
  const localize = useLocalize();
  const { who, when } = useWho();
  const { showToast } = useToastContext();
  const { data: page, isLoading, isError } = useProjectPageQuery(projectId, path);
  const save = useSaveProjectPage(projectId);
  const undo = useUndoProjectChange(projectId);
  const { user } = useAuthContext();
  const draftKey = `${user?.id ?? ''}/${projectId}/${path}`;
  /** The unsaved edit, null while reading. */
  const [draft, setState] = useState<Draft | null>(() => drafts.get(draftKey) ?? null);
  const setDraft = (next: Draft | null) => {
    if (next) {
      drafts.set(draftKey, next);
    } else {
      drafts.delete(draftKey);
    }
    setState(next);
  };
  const [showHistory, setShowHistory] = useState(false);
  const history = useProjectPageHistoryQuery(projectId, path, showHistory);

  const failed = (error: unknown) =>
    showToast({
      message: localize(
        statusOf(error) === 409 ? 'com_ui_project_page_conflict' : 'com_ui_project_page_error',
      ),
      severity: NotificationSeverity.ERROR,
      showIcon: true,
    });
  const revert = (commit: string) => undo.mutate(commit, { onError: failed });

  if (isLoading) {
    return <Loading label={localize('com_ui_loading')} />;
  }
  if (isError || !page) {
    return <p className="text-text-secondary text-sm">{localize('com_ui_project_page_missing')}</p>;
  }

  const editable = !readOnly && isTextPage(page.path) && page.text !== null;
  return (
    <article className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h2 className="text-text-primary me-auto min-w-0 text-lg font-semibold wrap-anywhere">
          {pageTitle(page.path, localize)}
        </h2>
        {editable && draft == null ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setDraft({ text: page.text ?? '', base: page.version })}
          >
            <Pencil className="size-4" aria-hidden="true" />
            {localize('com_ui_edit')}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-expanded={showHistory}
          onClick={() => setShowHistory((open) => !open)}
        >
          <History className="size-4" aria-hidden="true" />
          {localize('com_ui_project_history')}
        </Button>
      </div>

      {page.updatedAt ? (
        <p className="text-text-secondary text-xs">
          {localize('com_ui_project_updated_by', { who: who(page), when: when(page.updatedAt) })}
          {page.chat ? (
            <>
              {' · '}
              <Link className="underline" to={`/c/${page.chat}`}>
                {localize('com_ui_project_from_chat')}
              </Link>
            </>
          ) : null}
          {!readOnly && page.commit && page.op !== 'frame' ? (
            <>
              {' · '}
              <button
                type="button"
                className={cn('underline', disabledInkClasses)}
                disabled={undo.isLoading}
                onClick={() => revert(page.commit as string)}
              >
                {localize('com_ui_project_undo')}
              </button>
            </>
          ) : null}
        </p>
      ) : null}

      {showHistory ? (
        <ul className="border-border-light divide-border-light divide-y rounded-lg border">
          {(history.data?.changes ?? []).map((change) => (
            <li key={change.commit} className="flex items-center gap-2 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1">
                <span className="text-text-primary">{who(change, true)}</span>{' '}
                <span className="text-text-secondary">
                  {when(change.at)}
                  {change.op === 'undo' ? ` · ${localize('com_ui_project_undone')}` : ''}
                </span>
              </span>
              {readOnly || change.op === 'frame' ? null : (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={undo.isLoading}
                  onClick={() => revert(change.commit)}
                >
                  <Undo2 className="size-4" aria-hidden="true" />
                  {localize('com_ui_project_undo')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : null}

      {draft != null ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate(
              { path: page.path, content: draft.text, base: draft.base },
              { onSuccess: () => setDraft(null), onError: failed },
            );
          }}
        >
          <Textarea
            aria-label={pageTitle(page.path, localize)}
            value={draft.text}
            onChange={(event) => setDraft({ ...draft, text: event.target.value })}
            className="h-96 w-full resize-y"
            variant="transparent"
          />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setDraft(null)}>
              {localize('com_ui_cancel')}
            </Button>
            <Button type="submit" variant="submit" size="sm" disabled={save.isLoading}>
              {localize('com_ui_save')}
            </Button>
          </div>
        </form>
      ) : null}

      {draft == null && page.text === null ? (
        <Button
          type="button"
          variant="outline"
          className="self-start"
          onClick={() => downloadProjectDocument(projectId, page.path).catch(failed)}
        >
          <Download className="size-4" aria-hidden="true" />
          {localize('com_ui_download')}
        </Button>
      ) : null}
      {draft == null && page.text !== null ? (
        <div className="markdown prose light text-text-primary max-w-none min-w-0 wrap-anywhere">
          <MarkdownLite content={page.text} codeExecution={false} />
        </div>
      ) : null}
    </article>
  );
}
