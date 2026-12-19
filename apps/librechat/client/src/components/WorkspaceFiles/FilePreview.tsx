import { useEffect, useMemo, useState } from 'react';
import { Download, FolderInput, Trash2 } from 'lucide-react';
import { Button } from '@librechat/client';
import { useRecoilValue } from 'recoil';
import { Loading } from '~/components/Loading';
import { DetailPanel } from '~/components/PageShell';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { formatSize, formatWhen } from '~/utils';
import { blobTypeOf, previewKindOf, PREVIEW_LIMIT } from './paths';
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
        className="min-h-48 p-6"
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
        className="border-border-light bg-surface-secondary text-text-primary max-h-[60dvh] overflow-auto rounded-md border p-3 font-mono text-xs break-words whitespace-pre-wrap"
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
      className="border-border-light max-h-[60dvh] w-full rounded-md border object-contain"
    />
  ) : (
    <iframe
      src={url}
      title={entry.name}
      data-testid="files-preview-pdf"
      className="border-border-light h-[70dvh] w-full rounded-md border"
    />
  );
}

/**
 * The preview of one file, docked at the right of the table from 1024px and a sheet over the page under it (`DetailPanel`): a text, a picture or a PDF drawn
 * from the bytes the head hands the signed-in person, with download, move and delete above it. A type with no preview, a file too large to draw and a
 * failed read each say so in a sentence and leave the download.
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
  onMove: () => void;
  onDelete: () => void;
}) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  return (
    <DetailPanel label={entry.name} onClose={onClose} testId="files-preview">
      <div className="flex flex-col gap-3 p-4">
        <div className="min-w-0">
          <h2 className="text-text-primary text-base font-semibold break-words" dir="auto">
            {entry.name}
          </h2>
          <p className="text-text-secondary mt-0.5 text-xs break-all">{path}</p>
          <p className="text-text-secondary mt-0.5 text-xs tabular-nums">
            {formatSize(entry.size, lang)}
            {entry.modifiedAt ? ` · ${formatWhen(entry.modifiedAt, lang)}` : ''}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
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
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-9"
            onClick={onMove}
            data-testid="files-preview-move"
          >
            <FolderInput aria-hidden="true" className="h-4 w-4" />
            {localize('com_workspace_move')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-9"
            onClick={onDelete}
            data-testid="files-preview-delete"
          >
            <Trash2 aria-hidden="true" className="h-4 w-4" />
            {localize('com_workspace_delete')}
          </Button>
        </div>
        <Body path={path} entry={entry} />
      </div>
    </DetailPanel>
  );
}
