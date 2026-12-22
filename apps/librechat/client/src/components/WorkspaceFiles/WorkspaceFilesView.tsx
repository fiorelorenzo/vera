import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ChevronRight, Folder, FolderOpen, Trash2 } from 'lucide-react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Button } from '@librechat/client';
import { Loading } from '~/components/Loading';
import { PageShell } from '~/components/PageShell';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import FileList from './FileList';
import FilePreview from './FilePreview';
import FolderTree, { prefixesOf } from './FolderTree';
import MoveDialog from './MoveDialog';
import TrashView from './TrashView';
import UploadButton from './UploadButton';
import { crumbsOf, joinPath, parentOf } from './paths';
import {
  downloadFile,
  errorCode,
  useDeleteEntry,
  useFolder,
  useMoveEntry,
  useRestoreItem,
} from './useWorkspaceFiles';
import type { WorkspaceEntry } from './types';

/** How long a notice (what was done, and Undo) stays. */
export const NOTICE_MS = 8000;

/** `/files/<folder>`: each name encoded, `/` between them. */
export const folderUrl = (path: string): string =>
  `/files${path === '' ? '' : `/${path.split('/').map(encodeURIComponent).join('/')}`}`;

type Notice = { text: string; undo?: { id: string; voice: string } };

const LIST_ERROR: Partial<Record<string, TranslationKeys>> = {
  WORKSPACE_BUSY: 'com_workspace_error_busy',
  WORKSPACE_NOT_FOUND: 'com_workspace_folder_gone',
};

function Crumbs({ path, onOpen }: { path: string; onOpen: (path: string) => void }) {
  const localize = useLocalize();
  const crumbs = crumbsOf(path);
  const link =
    'text-text-secondary hover:text-text-primary focus-visible:ring-text-primary inline-flex min-h-9 items-center rounded-sm px-1 text-sm underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:outline-none';
  return (
    <nav aria-label={localize('com_workspace_breadcrumb')} data-testid="files-crumbs">
      <ol className="flex flex-wrap items-center gap-x-0.5">
        <li className="flex items-center">
          {crumbs.length === 0 ? (
            <span aria-current="page" className="text-text-primary px-1 text-sm font-semibold">
              {localize('com_workspace_all_folders')}
            </span>
          ) : (
            <button type="button" className={link} onClick={() => onOpen('')}>
              {localize('com_workspace_all_folders')}
            </button>
          )}
        </li>
        {crumbs.map((crumb, at) => (
          <li key={crumb.path} className="flex items-center">
            <ChevronRight
              aria-hidden="true"
              className="text-text-tertiary h-3.5 w-3.5 shrink-0 rtl:rotate-180"
            />
            {at === crumbs.length - 1 ? (
              <span
                aria-current="page"
                className="text-text-primary px-1 text-sm font-semibold"
                dir="auto"
              >
                {crumb.name}
              </span>
            ) : (
              <button type="button" className={link} onClick={() => onOpen(crumb.path)} dir="auto">
                {crumb.name}
              </button>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

function Empty({ top }: { top: boolean }) {
  const localize = useLocalize();
  const Icon = top ? Folder : FolderOpen;
  return (
    <div
      data-testid="files-empty"
      className="bg-surface-secondary flex flex-1 flex-col items-center justify-center rounded-2xl px-6 py-16 text-center"
    >
      <span className="bg-surface-tertiary text-text-secondary flex h-14 w-14 items-center justify-center rounded-2xl">
        <Icon className="h-7 w-7" aria-hidden="true" />
      </span>
      <h2 className="mt-4 text-base font-semibold text-balance">
        {localize(top ? 'com_workspace_top_empty_title' : 'com_workspace_empty_title')}
      </h2>
      <p className="text-text-secondary mt-1 max-w-sm text-sm text-pretty">
        {localize(top ? 'com_workspace_top_empty_body' : 'com_workspace_empty_body')}
      </p>
    </div>
  );
}

function NoticeBar({
  notice,
  busy,
  onUndo,
  onDone,
}: {
  notice: Notice;
  busy: boolean;
  onUndo: () => void;
  onDone: () => void;
}) {
  const localize = useLocalize();
  useEffect(() => {
    if (busy) {
      return undefined;
    }
    const timer = window.setTimeout(onDone, NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [busy, notice, onDone]);
  return (
    <div
      role="status"
      data-testid="files-notice"
      className="border-border-medium bg-surface-primary text-text-primary fixed inset-x-4 bottom-4 z-[60] mx-auto flex max-w-md items-center gap-3 rounded-xl border px-4 py-2 text-sm shadow-lg"
    >
      <span className="min-w-0 flex-1 break-words">{notice.text}</span>
      {notice.undo ? (
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          loading={busy}
          data-testid="files-notice-undo"
          onClick={onUndo}
        >
          {localize('com_workspace_undo')}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The Files page: the person's workspace, one folder per voice. From 1280px a tree of the folders, the open folder as a gridded table and the open file's
 * preview docked at the right; under that the table and a sheet for the preview (from 1024px the preview is still docked, and the tree gives way to a path);
 * on a phone a list that drills into folders and opens a preview over the page. Where it is: `/files/<folder>`, the open file `?open=<name>`, the trash `?view=trash`.
 * A file is downloaded, moved to another voice's folder or deleted to the trash, from which it is restored; a delete says so and offers Undo.
 */
export default function WorkspaceFilesView() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const splat = useParams()['*'] ?? '';
  const folder = useMemo(() => splat.split('/').filter(Boolean).join('/'), [splat]);
  const trashView = search.get('view') === 'trash';
  const openName = search.get('open');
  const top = folder === '';

  const listing = useFolder(folder, !trashView);
  const topListing = useFolder('');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(prefixesOf(folder)));
  useEffect(() => {
    setExpanded((held) => new Set([...held, ...prefixesOf(folder)]));
  }, [folder]);
  const toggle = useCallback(
    (path: string) =>
      setExpanded((held) => {
        const next = new Set(held);
        if (!next.delete(path)) {
          next.add(path);
        }
        return next;
      }),
    [],
  );

  const move = useMoveEntry();
  const remove = useDeleteEntry();
  const restore = useRestoreItem();
  const [moving, setMoving] = useState<WorkspaceEntry | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const voices = useMemo(
    () =>
      topListing.data?.entries
        .filter((entry) => entry.type === 'folder')
        .map((entry) => entry.name) ?? [],
    [topListing.data],
  );

  const entries = useMemo(() => listing.data?.entries ?? [], [listing.data]);
  const selected = useMemo(
    () =>
      openName == null
        ? undefined
        : entries.find((entry) => entry.type === 'file' && entry.name === openName),
    [entries, openName],
  );

  const openFolder = (path: string) => navigate(folderUrl(path));
  const closePreview = useCallback(() => {
    setSearch(
      (params) => {
        const next = new URLSearchParams(params);
        next.delete('open');
        return next;
      },
      { replace: true },
    );
  }, [setSearch]);
  const setView = (view: 'trash' | null) => {
    setSearch(view ? { view } : {}, { replace: false });
  };
  const pathOf = (entry: WorkspaceEntry) => joinPath(folder, entry.name);

  const handlers = {
    onOpen: (entry: WorkspaceEntry) =>
      entry.type === 'folder'
        ? openFolder(pathOf(entry))
        : setSearch({ open: entry.name }, { replace: false }),
    onDownload: (entry: WorkspaceEntry) => {
      downloadFile(pathOf(entry)).catch(() =>
        setNotice({ text: localize('com_workspace_download_failed') }),
      );
    },
    onMove: (entry: WorkspaceEntry) => {
      move.reset();
      setMoving(entry);
    },
    onDelete: (entry: WorkspaceEntry) =>
      remove.mutate(
        { path: pathOf(entry) },
        {
          onSuccess: (result) =>
            setNotice({
              text: localize('com_workspace_deleted', { name: entry.name }),
              undo: { id: result.trashId, voice: pathOf(entry).split('/')[0] },
            }),
          onError: () => setNotice({ text: localize('com_workspace_delete_failed') }),
        },
      ),
  };

  const undo = () => {
    if (notice?.undo) {
      restore.mutate(notice.undo, {
        onSuccess: () => setNotice(null),
        onError: () => setNotice({ text: localize('com_workspace_restore_failed') }),
      });
    }
  };

  const listCode = listing.isError ? errorCode(listing.error) : undefined;
  const dismissNotice = useCallback(() => setNotice(null), []);

  /** No workspace on this installation: the rail never offers the page, so this is an address typed by hand. One sentence, nothing to try again. */
  const notConfigured =
    topListing.isError && errorCode(topListing.error) === 'WORKSPACE_NOT_CONFIGURED';

  const unavailable = (
    <div
      role="alert"
      data-testid="files-error"
      className="border-status-error-border bg-status-error-subtle text-status-error rounded-xl border px-4 py-4 text-sm"
    >
      {localize('com_workspace_not_configured')}
    </div>
  );

  const content = trashView ? (
    <TrashView
      onRestored={(_item, path) =>
        setNotice({ text: localize('com_workspace_restored', { path }) })
      }
    />
  ) : (
    <div className="flex items-start gap-4">
      <FolderTree
        current={folder}
        openName={openName}
        expanded={expanded}
        onToggle={toggle}
        onOpen={openFolder}
        onOpenFile={(path, name) => navigate(`${folderUrl(path)}?open=${encodeURIComponent(name)}`)}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <Crumbs path={folder} onOpen={openFolder} />
        {top ? null : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-9 self-start min-[760px]:hidden"
            data-testid="files-back"
            onClick={() => openFolder(parentOf(folder))}
          >
            <ArrowLeft aria-hidden="true" className="h-4 w-4 rtl:rotate-180" />
            {localize(
              folder.includes('/') ? 'com_workspace_back_to' : 'com_workspace_back_to_all',
              { name: parentOf(folder).split('/').pop() ?? '' },
            )}
          </Button>
        )}

        {listing.isLoading ? <Loading label={localize('com_workspace_loading')} /> : null}

        {listing.isError ? (
          <div
            role="alert"
            data-testid="files-error"
            className="border-status-error-border bg-status-error-subtle text-status-error flex flex-col items-start gap-3 rounded-xl border px-4 py-4 text-sm"
          >
            <p>{localize(LIST_ERROR[listCode ?? ''] ?? 'com_workspace_error')}</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                listCode === 'WORKSPACE_NOT_FOUND' ? openFolder('') : listing.refetch()
              }
            >
              {localize(
                listCode === 'WORKSPACE_NOT_FOUND'
                  ? 'com_workspace_all_folders'
                  : 'com_workspace_retry',
              )}
            </Button>
          </div>
        ) : null}

        {listing.data != null && entries.length === 0 ? <Empty top={top} /> : null}

        {entries.length > 0 ? (
          <>
            <p className="sr-only" role="status">
              {localize(
                entries.length === 1 ? 'com_workspace_shown_one' : 'com_workspace_shown_other',
                {
                  count: entries.length,
                },
              )}
            </p>
            <FileList
              entries={entries}
              top={top}
              selectedName={selected?.name ?? null}
              handlers={handlers}
            />
            {listing.data?.truncated ? (
              <p className="text-text-secondary text-xs">{localize('com_workspace_truncated')}</p>
            ) : null}
          </>
        ) : null}
      </div>

      {selected ? (
        <FilePreview
          path={pathOf(selected)}
          entry={selected}
          onClose={closePreview}
          onDownload={() => handlers.onDownload(selected)}
          onMove={() => handlers.onMove(selected)}
          onDelete={() => {
            closePreview();
            handlers.onDelete(selected);
          }}
        />
      ) : null}
    </div>
  );

  const body = notConfigured ? unavailable : content;
  const actions = trashView ? (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-testid="files-back-to-files"
      onClick={() => setView(null)}
    >
      <ArrowLeft aria-hidden="true" className="h-4 w-4 rtl:rotate-180" />
      {localize('com_workspace_trash_back')}
    </Button>
  ) : (
    <div className="flex items-center gap-2">
      {top ? null : <UploadButton folder={folder} onDone={(text) => setNotice({ text })} />}
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="files-open-trash"
        onClick={() => setView('trash')}
      >
        <Trash2 aria-hidden="true" className="h-4 w-4" />
        {localize('com_workspace_trash')}
      </Button>
    </div>
  );

  return (
    <PageShell
      title={localize('com_workspace_title')}
      width="wide"
      actions={notConfigured ? undefined : actions}
    >
      {trashView || notConfigured ? null : (
        <p className="text-text-secondary mb-4 text-sm">{localize('com_workspace_subtitle')}</p>
      )}
      {body}
      {moving ? (
        <MoveDialog
          entry={moving}
          from={pathOf(moving)}
          voices={voices}
          busy={move.isLoading}
          error={move.isError ? move.error : null}
          onClose={() => setMoving(null)}
          onConfirm={(to) =>
            move.mutate(
              { from: pathOf(moving), to },
              {
                onSuccess: () => {
                  setMoving(null);
                  setNotice({
                    text: localize('com_workspace_moved', { name: moving.name, path: to }),
                  });
                },
              },
            )
          }
        />
      ) : null}
      {notice ? (
        <NoticeBar notice={notice} busy={restore.isLoading} onUndo={undo} onDone={dismissNotice} />
      ) : null}
    </PageShell>
  );
}
