import { Trash2, Undo2 } from 'lucide-react';
import { Button } from '@librechat/client';
import { useRecoilValue } from 'recoil';
import { Loading } from '~/components/Loading';
import useAgentNames from '~/hooks/Config/useAgentNames';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { formatWhen } from '~/utils';
import { nameOf, parentOf, shownPath } from './paths';
import { errorCode, useFolder, useRestoreItem, useTrash } from './useWorkspaceFiles';
import type { TrashItem } from './types';
import store from '~/store';

const RESTORE_ERROR: Partial<Record<string, TranslationKeys>> = {
  WORKSPACE_TAKEN: 'com_workspace_restore_taken',
  WORKSPACE_BUSY: 'com_workspace_error_busy',
};

const HEAD = 'px-4 py-2.5 text-xs font-semibold text-text-secondary';
const CELL = 'border-l border-border-light px-4 py-1 align-middle';

/**
 * The trash: what a person or an agent deleted or overwrote in the last 30 days, newest first, each with Restore, which puts it back where it was when that place
 * is free. A restore that cannot say why: the place is taken, or a run is writing the folder.
 */
export default function TrashView({
  onRestored,
}: {
  onRestored: (item: TrashItem, path: string) => void;
}) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const { data, isLoading, isError, refetch } = useTrash();
  const restore = useRestoreItem();
  const items = data?.items ?? [];
  const top = useFolder('').data?.entries ?? [];
  const agentName = useAgentNames([
    ...top.filter((entry) => entry.type === 'folder').map((entry) => entry.name),
    ...items.map((item) => item.voice),
  ]);
  /** Where an item was: the folder it sat in, from the agent's name. */
  const placeOf = (item: TrashItem): string =>
    shownPath([item.voice, parentOf(item.path)].filter(Boolean).join('/'), agentName);
  const code = restore.isError ? errorCode(restore.error) : undefined;

  const restoreItem = (item: TrashItem) =>
    restore.mutate(
      { id: item.id, voice: item.voice },
      { onSuccess: (result) => onRestored(item, result.path) },
    );
  const restoreButton = (item: TrashItem) => (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="min-h-9"
      loading={restore.isLoading && restore.variables?.id === item.id}
      disabled={restore.isLoading}
      aria-label={localize('com_workspace_restore_named', { name: nameOf(item.path) })}
      data-testid="files-restore"
      onClick={() => restoreItem(item)}
    >
      <Undo2 aria-hidden="true" className="h-4 w-4" />
      {localize('com_workspace_restore')}
    </Button>
  );

  return (
    <>
      <p className="text-text-secondary text-sm">{localize('com_workspace_trash_subtitle')}</p>

      {restore.isError ? (
        <p
          role="alert"
          data-testid="files-restore-error"
          className="border-status-error-border bg-status-error-subtle text-status-error mt-4 rounded-md border px-3 py-3 text-sm"
        >
          {localize(RESTORE_ERROR[code ?? ''] ?? 'com_workspace_restore_failed')}
        </p>
      ) : null}

      {isLoading ? <Loading label={localize('com_workspace_trash_loading')} /> : null}

      {isError ? (
        <div
          role="alert"
          className="border-status-error-border bg-status-error-subtle text-status-error mt-4 flex flex-col items-start gap-3 rounded-xl border px-4 py-4 text-sm"
        >
          <p>{localize('com_workspace_trash_error')}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => refetch()}>
            {localize('com_workspace_retry')}
          </Button>
        </div>
      ) : null}

      {data != null && items.length === 0 ? (
        <div
          data-testid="files-trash-empty"
          className="bg-surface-secondary mt-5 flex flex-col items-center justify-center rounded-2xl px-6 py-16 text-center"
        >
          <span className="bg-surface-tertiary text-text-secondary flex h-14 w-14 items-center justify-center rounded-2xl">
            <Trash2 className="h-7 w-7" aria-hidden="true" />
          </span>
          <h2 className="mt-4 text-base font-semibold text-balance">
            {localize('com_workspace_trash_empty_title')}
          </h2>
          <p className="text-text-secondary mt-1 max-w-sm text-sm text-pretty">
            {localize('com_workspace_trash_empty_body')}
          </p>
        </div>
      ) : null}

      {items.length > 0 ? (
        <>
          <div
            role="region"
            tabIndex={0}
            aria-label={localize('com_workspace_trash')}
            className="border-border-medium focus-visible:ring-text-primary mt-5 hidden overflow-x-auto rounded-sm border focus-visible:ring-2 focus-visible:outline-none min-[760px]:block"
          >
            <table
              className="w-full table-fixed border-collapse text-left"
              data-testid="files-trash-table"
            >
              <caption className="sr-only">{localize('com_workspace_trash')}</caption>
              <colgroup>
                <col />
                <col className="w-56" />
                <col className="w-40" />
                <col className="w-36" />
              </colgroup>
              <thead>
                <tr className="border-border-heavy bg-surface-secondary border-b-2">
                  <th scope="col" className={HEAD}>
                    {localize('com_workspace_col_name')}
                  </th>
                  <th scope="col" className={`${HEAD} border-border-light border-l`}>
                    {localize('com_workspace_col_from')}
                  </th>
                  <th scope="col" className={`${HEAD} border-border-light border-l`}>
                    {localize('com_workspace_col_deleted')}
                  </th>
                  <th scope="col" className={`${HEAD} border-border-light border-l`}>
                    <span className="sr-only">{localize('com_workspace_col_actions')}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr
                    key={`${item.voice}/${item.id}`}
                    data-testid="files-trash-row"
                    className="border-border-light bg-presentation even:bg-surface-secondary h-12 border-b last:border-b-0"
                  >
                    <td className="max-w-0 px-4 py-1 align-middle">
                      <span
                        className="text-text-primary block truncate text-sm font-medium"
                        dir="auto"
                      >
                        {nameOf(item.path)}
                      </span>
                    </td>
                    <td className={`${CELL} max-w-0`}>
                      <span className="text-text-primary block truncate text-sm" dir="auto">
                        {placeOf(item)}
                      </span>
                    </td>
                    <td className={`${CELL} whitespace-nowrap tabular-nums`}>
                      <time dateTime={item.deletedAt} className="text-text-primary text-sm">
                        {formatWhen(item.deletedAt, lang)}
                      </time>
                    </td>
                    <td className={`${CELL} text-right whitespace-nowrap`}>
                      {restoreButton(item)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul
            data-testid="files-trash-cards"
            aria-label={localize('com_workspace_trash')}
            className="border-border-medium mt-5 rounded-md border min-[760px]:hidden"
          >
            {items.map((item) => (
              <li
                key={`${item.voice}/${item.id}`}
                data-testid="files-trash-card"
                className="border-border-light flex items-center gap-3 border-b px-3 py-2 last:border-b-0"
              >
                <span className="min-w-0 flex-1">
                  <span className="text-text-primary block truncate text-sm font-medium" dir="auto">
                    {nameOf(item.path)}
                  </span>
                  <span className="text-text-secondary block truncate text-xs" dir="auto">
                    {placeOf(item)} · {formatWhen(item.deletedAt, lang)}
                  </span>
                </span>
                {restoreButton(item)}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </>
  );
}
