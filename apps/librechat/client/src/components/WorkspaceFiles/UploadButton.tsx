import { useRef } from 'react';
import { Upload } from 'lucide-react';
import { Button } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { errorCode, useUploadFile } from './useWorkspaceFiles';
import { nameOf } from './paths';
import useAgentNames from '~/hooks/Config/useAgentNames';
import { useLocalize } from '~/hooks';

/** The workspace's cap on one file, asked before the bytes are sent. */
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

const UPLOAD_ERROR: Partial<Record<string, TranslationKeys>> = {
  WORKSPACE_TAKEN: 'com_workspace_upload_taken',
  WORKSPACE_TOO_LARGE: 'com_workspace_upload_too_large',
  WORKSPACE_BUSY: 'com_workspace_error_busy',
};

/** Adds a file from the person's device to the current folder of a voice, naming it, and says how it went. */
export default function UploadButton({
  folder,
  onDone,
}: {
  folder: string;
  onDone: (text: string) => void;
}) {
  const localize = useLocalize();
  const input = useRef<HTMLInputElement>(null);
  const upload = useUploadFile();
  const agentName = useAgentNames();
  const label = localize('com_workspace_upload_to', {
    name: folder.includes('/') ? nameOf(folder) : agentName(folder),
  });

  const add = (file: File) => {
    if (file.size > MAX_UPLOAD_BYTES) {
      onDone(localize('com_workspace_upload_too_large', { name: file.name }));
      return;
    }
    upload.mutate(
      { folder, file },
      {
        onSuccess: () => onDone(localize('com_workspace_uploaded', { name: file.name })),
        onError: (error) =>
          onDone(
            localize(UPLOAD_ERROR[errorCode(error) ?? ''] ?? 'com_workspace_upload_failed', {
              name: file.name,
            }),
          ),
      },
    );
  };

  return (
    <>
      <input
        ref={input}
        type="file"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        data-testid="files-upload-input"
        onChange={(event) => {
          const file = event.target.files?.[0];
          /* The same file picked again, after a rename elsewhere, still raises a change. */
          event.target.value = '';
          if (file) {
            add(file);
          }
        }}
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        loading={upload.isLoading}
        disabled={upload.isLoading}
        data-testid="files-upload"
        title={folder}
        aria-label={label}
        onClick={() => input.current?.click()}
      >
        <Upload aria-hidden="true" className="h-4 w-4" />
        {/* A phone's header has room for the verb alone; the button's name still says where. */}
        <span className="sm:hidden">{localize('com_workspace_upload')}</span>
        <span className="max-w-72 truncate max-sm:hidden">{label}</span>
      </Button>
    </>
  );
}
