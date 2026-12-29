import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowLeft, Download, FolderInput, Trash2, X } from 'lucide-react';
import { Button, useMediaQuery } from '@librechat/client';
import { useRecoilValue } from 'recoil';
import { Loading } from '~/components/Loading';
import { DETAIL_DOCKED_QUERY, escapeBelongsToPopup } from '~/components/PageShell/DetailPanel';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { formatSize, formatWhen } from '~/utils';
import { blobTypeOf, nameOf, previewKindOf, shownPath, PREVIEW_LIMIT } from './paths';
import useFolderNames from './useFolderNames';
import { errorCode, useFileBytes } from './useWorkspaceFiles';
import type { WorkspaceEntry } from './types';
import store from '~/store';

/** An object URL for the bytes of a picture or a PDF, revoked when it is replaced or the preview closes. */
function useBlobUrl(bytes: ArrayBuffer | undefined, type: string): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (bytes == null) {
      setUrl(null);
      return undefined;
    }
    const made = URL.createObjectURL(new Blob([bytes], { type }));
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [bytes, type]);
  return url;
}

function Note({ children, tone = 'neutral' }: { children: string; tone?: 'neutral' | 'error' }) {
  return (
    <p
      role={tone === 'error' ? 'alert' : undefined}
      className={
        tone === 'error'
          ? 'border-status-error-border bg-status-error-subtle text-status-error rounded-md border px-3 py-3 text-sm'
          : 'bg-surface-secondary text-text-secondary rounded-md px-3 py-3 text-sm'
      }
    >
      {children}
    </p>
  );
}

const READ_ERROR: Partial<Record<string, TranslationKeys>> = {
  WORKSPACE_BUSY: 'com_workspace_error_busy',
  WORKSPACE_NOT_FOUND: 'com_workspace_preview_gone',
  WORKSPACE_TOO_LARGE: 'com_workspace_preview_too_large',
};

function Body({ path, entry }: { path: string; entry: WorkspaceEntry }) {
  const localize = useLocalize();
  const kind = previewKindOf(entry.name);
  const tooLarge = kind !== 'none' && entry.size > PREVIEW_LIMIT[kind];
  const { data, isLoading, isError, error } = useFileBytes(
    path,
    entry.modifiedAt,
    kind !== 'none' && !tooLarge,
  );
  const url = useBlobUrl(
    kind === 'image' || kind === 'pdf' ? data : undefined,
    blobTypeOf(entry.name),
  );
  const text = useMemo(() => {
    if (kind !== 'text' || data == null) {
      return null;
    }
    const decoded = new TextDecoder('utf-8').decode(data);
    return decoded.includes('\u0000') ? false : decoded;
  }, [kind, data]);

  if (kind === 'none') {
    return <Note>{localize('com_workspace_preview_unsupported')}</Note>;
  }
  if (tooLarge) {
    return <Note>{localize('com_workspace_preview_too_large')}</Note>;
  }
  if (isLoading) {
    return (
      <Loading
        className="min-h-48 flex-1 p-6"
        label={localize('com_workspace_preview_loading')}
        testId="files-preview-loading"
      />
    );
  }
  if (isError) {
    return (
      <Note tone="error">
        {localize(READ_ERROR[errorCode(error) ?? ''] ?? 'com_workspace_preview_error')}
      </Note>
    );
  }
  if (kind === 'text') {
    return text === false ? (
      <Note>{localize('com_workspace_preview_binary')}</Note>
    ) : (
      <pre
        tabIndex={0}
        aria-label={entry.name}
        data-testid="files-preview-text"
        dir="auto"
        className="border-border-light bg-surface-secondary text-text-primary focus-visible:ring-text-primary min-h-0 flex-1 overflow-auto rounded-md border p-3 font-mono text-xs break-words whitespace-pre-wrap focus-visible:ring-2 focus-visible:outline-none"
      >
        {text}
      </pre>
    );
  }
  if (url == null) {
    return null;
  }
  return kind === 'image' ? (
    <img
      src={url}
      alt={entry.name}
      data-testid="files-preview-image"
      className="border-border-light min-h-0 w-full flex-1 rounded-md border object-scale-down"
    />
  ) : (
    <iframe
      src={url}
      title={entry.name}
      data-testid="files-preview-pdf"
      className="border-border-light min-h-0 w-full flex-1 rounded-md border"
    />
  );
}

/**
 * The room an opened file takes: the rest of the page beside the tree from 1024px, the whole page under it, with a way back instead of a close
 * button. Escape closes it either way. Under 1024px the focus moves in and returns to the row that opened it.
 */
function Shell({
  path,
  onClose,
  title,
  actions,
  children,
}: {
  /** The open file's whole path. */
  path: string;
  onClose: () => void;
  title: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const localize = useLocalize();
  const docked = useMediaQuery(DETAIL_DOCKED_QUERY);
  const back = useRef<HTMLButtonElement>(null);
  const section = useRef<HTMLElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      /* A dialog or a menu that took the key has prevented it. */
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return;
      }
      /* An open folder in the tree says it is expanded too, and is no popup. */
      const inTree = document.activeElement?.closest('[data-testid="files-tree"]') != null;
      if (inTree || !escapeBelongsToPopup()) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useLayoutEffect(() => {
    if (!docked) {
      back.current?.focus();
    }
  }, [docked]);

  /* Closed from inside, the preview takes the focus with it: it goes back to the file's row in the tree. */
  useLayoutEffect(() => {
    const node = section.current;
    return () => {
      if (!node?.contains(document.activeElement)) {
        return;
      }
      window.requestAnimationFrame(() => {
        if (document.activeElement !== document.body) {
          return;
        }
        Array.from(document.querySelectorAll<HTMLElement>('[data-tree-item]'))
          .find((row) => row.dataset.treeItem === `file:${path}`)
          ?.focus();
      });
    };
  }, [path]);

  return (
    <section
      ref={section}
      aria-label={nameOf(path)}
      data-testid="files-preview"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto"
    >
      <header className="border-border-light flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-2 md:px-6">
        <div className="flex min-w-0 flex-1 basis-72 items-center gap-2">
          {docked ? null : (
            <Button
              ref={back}
              type="button"
              variant="subtle"
              size="icon"
              className="-ms-3 size-11 shrink-0"
              aria-label={localize('com_workspace_trash_back')}
              data-testid="files-preview-back"
              onClick={onClose}
            >
              <ArrowLeft aria-hidden="true" className="h-5 w-5 rtl:rotate-180" />
            </Button>
          )}
          <div className="min-w-0">{title}</div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {actions}
          {docked ? (
            <Button
              type="button"
              variant="subtle"
              size="icon"
              className="size-11 shrink-0"
              aria-label={localize('com_ui_close')}
              data-testid="files-preview-close"
              onClick={onClose}
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      </header>
      <div className="flex min-h-64 flex-1 flex-col p-4 md:px-6">{children}</div>
    </section>
  );
}

/** The name heading of a file the page cannot show. */
function Name({ path }: { path: string }) {
  return (
    <h2 className="text-text-primary text-base font-semibold [overflow-wrap:anywhere]" dir="auto">
      {nameOf(path)}
    </h2>
  );
}

/** A link to a file that is not in its folder. */
export function FileGone({ path, onClose }: { path: string; onClose: () => void }) {
  const localize = useLocalize();
  return (
    <Shell path={path} onClose={onClose} title={<Name path={path} />}>
      <Note tone="error">{localize('com_workspace_preview_gone')}</Note>
    </Shell>
  );
}

/** A link to a file past the cut of a long folder: nothing says its size or date, so it is downloaded and not drawn. */
export function FileUnlisted({
  path,
  onClose,
  onDownload,
}: {
  path: string;
  onClose: () => void;
  onDownload: () => void;
}) {
  const localize = useLocalize();
  return (
    <Shell
      path={path}
      onClose={onClose}
      title={<Name path={path} />}
      actions={
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-9"
          onClick={onDownload}
          data-testid="files-preview-download"
        >
          <Download aria-hidden="true" className="h-4 w-4" />
          {localize('com_ui_download')}
        </Button>
      }
    >
      <Note>{localize('com_workspace_preview_unlisted')}</Note>
    </Shell>
  );
}

/**
 * The preview of one file: a text, a picture or a PDF drawn from the bytes the head hands the signed-in person, using all the height there is, under a
 * compact header with download, move and delete. A type with no preview, a file too large to draw and a failed read each say so in a sentence and
 * leave the download.
 */
export default function FilePreview({
  path,
  entry,
  onClose,
  onDownload,
  onMove,
  onDelete,
}: {
  path: string;
  entry: WorkspaceEntry;
  onClose: () => void;
  onDownload: () => void;
  onMove?: () => void;
  onDelete: () => void;
}) {
  const agentName = useFolderNames();
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const action = (
    id: string,
    Icon: typeof Download,
    label: string,
    onClick: () => void,
    labelClass?: string,
  ): ReactNode => (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="min-h-9"
      onClick={onClick}
      data-testid={`files-preview-${id}`}
    >
      <Icon aria-hidden="true" className="h-4 w-4" />
      <span className={labelClass}>{label}</span>
    </Button>
  );
  return (
    <Shell
      path={path}
      onClose={onClose}
      title={
        <>
          <h2
            className="text-text-primary line-clamp-2 text-base font-semibold [overflow-wrap:anywhere]"
            title={entry.name}
            dir="auto"
          >
            {entry.name}
          </h2>
          <p className="text-text-secondary text-xs [overflow-wrap:anywhere] tabular-nums">
            {shownPath(path, agentName)}
            <span className="whitespace-nowrap">{` · ${formatSize(entry.size, lang)}`}</span>
            {entry.modifiedAt ? (
              <span className="whitespace-nowrap">{` · ${formatWhen(entry.modifiedAt, lang)}`}</span>
            ) : null}
          </p>
        </>
      }
      actions={
        <>
          {action('download', Download, localize('com_ui_download'), onDownload)}
          {onMove ? action('move', FolderInput, localize('com_workspace_move'), onMove) : null}
          {/* On a phone the three words do not fit one line: the bin says the third. */}
          {action(
            'delete',
            Trash2,
            localize(onMove ? 'com_workspace_delete' : 'com_ui_delete'),
            onDelete,
            'max-sm:sr-only',
          )}
        </>
      }
    >
      <Body path={path} entry={entry} />
    </Shell>
  );
}
