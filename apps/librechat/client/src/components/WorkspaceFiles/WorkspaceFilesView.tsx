import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowLeft, Folder, FolderOpen, Trash2 } from 'lucide-react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Button } from '@librechat/client';
import { PageShell } from '~/components/PageShell';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import FilePreview, { FileGone } from './FilePreview';
import FolderTree, { FolderError, prefixesOf } from './FolderTree';
import MoveDialog from './MoveDialog';
import TrashView from './TrashView';
import UploadButton from './UploadButton';
import { isInside, joinPath, parentOf } from './paths';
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

/** An empty workspace and an empty folder, each in its own words. */
function Empty({ top, children }: { top: boolean; children?: ReactNode }) {
  const localize = useLocalize();
  const Icon = top ? Folder : FolderOpen;
  return (
    <div
      data-testid="files-empty"
      className="flex flex-1 flex-col items-center justify-center px-6 py-10 text-center"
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
      {children}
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
 * The Files page: the person's workspace, one folder per voice. From 1024px the tree at the left, the one place a file is picked, and the rest of the
 * page for the opened file; under it the tree is the page and a file opens over it, with a way back. Where it is: `/files/<folder>`, the open file
 * `?open=<name>`, the trash `?view=trash`. A file or a folder is downloaded, moved to another voice's folder or deleted to the trash, from which it
 * is restored; a delete says so and offers Undo.
 */
export default function WorkspaceFilesView() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const location = useLocation();
  const [search, setSearch] = useSearchParams();
  const splat = useParams()['*'] ?? '';
  const folder = useMemo(() => splat.split('/').filter(Boolean).join('/'), [splat]);
  const trashView = search.get('view') === 'trash';
  const openName = search.get('open');

  const listing = useFolder(folder, !trashView);
  const topListing = useFolder('');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(prefixesOf(folder)));
  /* A folder the person chose in the tree was opened or closed by that choice; one reached by its address is opened with those above it. */
  const chosen = useRef<string | null>(null);
  useEffect(() => {
    const byHand = chosen.current === folder;
    chosen.current = null;
    if (!byHand) {
      setExpanded((held) => new Set([...held, ...prefixesOf(folder)]));
    }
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
  const [moving, setMoving] = useState<{ path: string; entry: WorkspaceEntry } | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const voices = useMemo(
    () =>
      topListing.data?.entries
        .filter((entry) => entry.type === 'folder')
        .map((entry) => entry.name) ?? [],
    [topListing.data],
  );

  const entries = listing.data?.entries;
  const selected =
    openName == null
      ? undefined
      : entries?.find((entry) => entry.type === 'file' && entry.name === openName);
  const openPath = openName == null ? null : joinPath(folder, openName);
  /* A move or a delete reads the lists again before it says it is done: the file it took away is not one that a link lost. */
  const gone =
    openName != null &&
    selected == null &&
    listing.data != null &&
    !listing.data.truncated &&
    !listing.isFetching &&
    !move.isLoading &&
    !remove.isLoading;

  const openFolder = (path: string, empty: boolean) => {
    if (!empty) {
      toggle(path);
    }
    if (path !== folder) {
      chosen.current = path;
    }
    if (path !== folder || openName != null) {
      navigate(folderUrl(path));
    }
  };
  const openFile = (dir: string, name: string) =>
    navigate(`${folderUrl(dir)}?open=${encodeURIComponent(name)}`, {
      /* One step of history per opened file, so Back closes it; picking the next one takes its place. */
      replace: openName != null,
      state: openName == null ? { openedOver: folder } : location.state,
    });
  const dropOpen = useCallback(
    () =>
      setSearch(
        (params) => {
          const next = new URLSearchParams(params);
          next.delete('open');
          return next;
        },
        { replace: true },
      ),
    [setSearch],
  );
  /* Back where the file was opened from when that was its own folder, so no dead step is left in the history. */
  const openedOver = (location.state as { openedOver?: string } | null)?.openedOver;
  const closePreview = useCallback(() => {
    if (openedOver === folder) {
      navigate(-1);
      return;
    }
    dropOpen();
  }, [openedOver, folder, navigate, dropOpen]);
  const setView = (view: 'trash' | null) => {
    setSearch(view ? { view } : {}, { replace: false });
  };
  /** Where the page stands was moved or deleted: it steps out of it. */
  const leave = (path: string) => {
    if (folder !== '' && isInside(folder, path)) {
      navigate(folderUrl(parentOf(path)), { replace: true });
    } else if (path === openPath) {
      /* In place, not a step back: history answers late, and the preview would call the file gone meanwhile. */
      dropOpen();
    }
  };

  const handlers = {
    onDownload: (path: string) => {
      downloadFile(path).catch(() =>
        setNotice({ text: localize('com_workspace_download_failed') }),
      );
    },
    onMove: (path: string, entry: WorkspaceEntry) => {
      move.reset();
      setMoving({ path, entry });
    },
    onDelete: (path: string, entry: WorkspaceEntry) =>
      remove.mutate(
        { path },
        {
          onSuccess: (result) => {
            leave(path);
            setNotice({
              text: localize('com_workspace_deleted', { name: entry.name }),
              undo: { id: result.trashId, voice: path.split('/')[0] },
            });
          },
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

  const failed = [listing, topListing].find((one) => one.isError);
  const noFolders =
    topListing.data != null && !topListing.data.entries.some((entry) => entry.type === 'folder');
  const covering = selected != null || gone;

  const uploadHere =
    folder === '' ? null : (
      <div className="mt-4 flex flex-col items-center gap-2">
        <p className="text-text-secondary text-xs [overflow-wrap:anywhere]">
          {localize('com_workspace_current_folder', { name: folder })}
        </p>
        <UploadButton
          folder={folder}
          testId="files-pane-upload"
          onDone={(text) => setNotice({ text })}
        />
      </div>
    );

  let pane: ReactNode = null;
  if (selected && openPath != null) {
    pane = (
      <FilePreview
        key={openPath}
        path={openPath}
        entry={selected}
        onClose={closePreview}
        onDownload={() => handlers.onDownload(openPath)}
        onMove={() => handlers.onMove(openPath, selected)}
        onDelete={() => handlers.onDelete(openPath, selected)}
      />
    );
  } else if (gone && openName != null) {
    pane = <FileGone name={openName} onClose={closePreview} />;
  } else if (noFolders) {
    pane = <Empty top />;
  } else if (openName == null && entries != null) {
    pane =
      folder !== '' && entries.length === 0 ? (
        <Empty top={false}>{uploadHere}</Empty>
      ) : (
        <div
          data-testid="files-pick"
          className="flex flex-1 flex-col items-center justify-center px-6 py-10 text-center"
        >
          <p className="text-text-secondary max-w-sm text-base text-balance">
            {localize('com_workspace_pick_file')}
          </p>
          {uploadHere}
        </div>
      );
  }

  const files = (
    <div className="relative flex min-h-0 flex-1">
      <div
        data-testid="files-tree-column"
        className={cn(
          'border-border-light flex w-full flex-col gap-2 overflow-y-auto px-2 py-3 md:px-4 lg:w-72 lg:shrink-0 lg:border-e lg:px-3',
          /* Hidden, not unmounted: the tree keeps its place and its open folders while a file covers it. */
          covering && 'max-lg:invisible',
        )}
      >
        {failed ? (
          <FolderError
            error={failed.error}
            onRetry={() => failed.refetch()}
            onTop={() => navigate(folderUrl(''))}
          />
        ) : null}
        <FolderTree
          current={folder}
          openPath={openPath}
          expanded={expanded}
          onToggle={toggle}
          onOpen={openFolder}
          onOpenFile={openFile}
          {...handlers}
        />
        {entries != null && entries.length > 0 ? (
          <p className="sr-only" role="status">
            {localize(
              entries.length === 1 ? 'com_workspace_shown_one' : 'com_workspace_shown_other',
              { count: entries.length },
            )}
          </p>
        ) : null}
      </div>
      <div
        className={cn(
          'bg-presentation min-h-0 min-w-0 flex-1 flex-col overflow-y-auto',
          covering || noFolders ? 'flex max-lg:absolute max-lg:inset-0' : 'hidden lg:flex',
        )}
      >
        {pane}
      </div>
    </div>
  );

  const content = trashView ? (
    <TrashView
      onRestored={(_item, path) =>
        setNotice({ text: localize('com_workspace_restored', { path }) })
      }
    />
  ) : (
    files
  );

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
      {folder === '' ? null : (
        <UploadButton folder={folder} onDone={(text) => setNotice({ text })} />
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="files-open-trash"
        onClick={() => setView('trash')}
      >
        <Trash2 aria-hidden="true" className="h-4 w-4" />
        <span className="max-sm:sr-only">{localize('com_workspace_trash')}</span>
      </Button>
    </div>
  );

  return (
    <PageShell
      title={localize('com_workspace_title')}
      width="wide"
      fullWidth
      bleed={!trashView && !notConfigured}
      actions={notConfigured ? undefined : actions}
    >
      {notConfigured ? unavailable : content}
      {moving ? (
        <MoveDialog
          entry={moving.entry}
          from={moving.path}
          voices={voices}
          busy={move.isLoading}
          error={move.isError ? move.error : null}
          onClose={() => setMoving(null)}
          onConfirm={(to) =>
            move.mutate(
              { from: moving.path, to },
              {
                onSuccess: () => {
                  setMoving(null);
                  leave(moving.path);
                  setNotice({
                    text: localize('com_workspace_moved', { name: moving.entry.name, path: to }),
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
