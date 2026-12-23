import { useRef } from 'react';
import { Upload } from 'lucide-react';
import { Button } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { errorCode, useUploadFile } from './useWorkspaceFiles';
import { nameOf } from './paths';
import { useLocalize } from '~/hooks';

/** The workspace's cap on one file, asked before the bytes are sent. */
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

const UPLOAD_ERROR: Partial<Record<string, TranslationKeys>> = {
  WORKSPACE_TAKEN: 'com_workspace_upload_taken',
  WORKSPACE_TOO_LARGE: 'com_workspace_upload_too_large',
  WORKSPACE_BUSY: 'com_workspace_error_busy',
};

/** Adds a file from the person's device to the current folder of a voice, naming it,, and says how it went. */
export default function UploadButton({
  folder,
  onDone,
  testId = 'files-upload',
}: {
  folder: string;
  onDone: (text: string) => void;
  testId?: string;
}) {
  const localize = useLocalize();
  const input = useRef<HTMLInputElement>(null);
  const upload = useUploadFile();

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
        data-testid={`${testId}-input`}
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
        data-testid={testId}
        title={folder}
        onClick={() => input.current?.click()}
      >
        <Upload aria-hidden="true" className="h-4 w-4" />
        <span className="max-w-36 truncate md:max-w-72">
          {localize('com_workspace_upload_to', { name: nameOf(folder) })}
        </span>
      </Button>
    </>
  );
}
