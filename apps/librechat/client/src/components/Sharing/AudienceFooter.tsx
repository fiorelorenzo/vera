import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Button, Spinner } from '@librechat/client';
import { useLocalize } from '~/hooks';

const COPIED_MS = 2000;

/** Copy link at the left, the one press that saves at the right, and what went wrong when it did not save. */
export default function AudienceFooter({
  testId,
  copyUrl,
  shared,
  disabled,
  busy,
  error,
  onSubmit,
  focus,
}: {
  testId: string;
  /** Where the thing opens; null while there is no address to copy. */
  copyUrl: string | null;
  /** Whether it is shared already, which turns Share into Save. */
  shared: boolean;
  disabled: boolean;
  busy: boolean;
  error: string | null;
  onSubmit: () => void;
  /** The button that takes the focus as the footer comes back from a question asked in its place. */
  focus?: 'save' | 'copy';
}) {
  const localize = useLocalize();
  const [copied, setCopied] = useState(false);
  const saveRef = useRef<HTMLButtonElement>(null);
  const copyRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focus != null) {
      (focus === 'save' ? saveRef : copyRef).current?.focus();
    }
  }, [focus]);
  useEffect(() => {
    if (!copied) {
      return undefined;
    }
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () => {
    if (copyUrl == null) {
      return;
    }
    navigator.clipboard
      .writeText(copyUrl)
      .then(() => setCopied(true))
      .catch(() => setCopied(false));
  };

  return (
    <div className="flex flex-col gap-2">
      {error != null ? (
        <p role="alert" data-testid={`${testId}-error`} className="text-status-error text-sm">
          {error}
        </p>
      ) : null}
      <div className="flex items-center justify-between gap-3">
        <Button
          ref={copyRef}
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={copyUrl == null}
          onClick={copy}
          data-testid={`${testId}-copy`}
        >
          {copied ? (
            <Check className="size-4" aria-hidden="true" />
          ) : (
            <Copy className="size-4" aria-hidden="true" />
          )}
          <span>{localize(copied ? 'com_audience_copied' : 'com_audience_copy')}</span>
        </Button>
        <Button
          ref={saveRef}
          type="button"
          variant="submit"
          className="min-h-11"
          disabled={disabled || busy}
          onClick={onSubmit}
          data-testid={`${testId}-save`}
        >
          {busy ? <Spinner className="size-4" /> : null}
          {localize(shared ? 'com_ui_save' : 'com_ui_share')}
        </Button>
      </div>
    </div>
  );
}
