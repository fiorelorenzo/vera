import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { Callout } from '~/components/TenantSettings/ui';

/**
 * The skills service did not answer: one sentence saying what is missing (never a guess in its place) and a way to ask again. The page
 * also asks again by itself every half minute (`useLibrary`).
 */
export function LibraryNotice({
  onRetry,
  busy,
  text = 'com_skills_service_down',
}: {
  onRetry: () => void;
  busy: boolean;
  text?: TranslationKeys;
}) {
  const localize = useLocalize();
  return (
    <Callout tone="warn" role="status">
      <p>{localize(text)}</p>
      <Button
        type="button"
        variant="outline"
        className="mt-2 min-h-11"
        disabled={busy}
        onClick={onRetry}
      >
        {localize('com_skills_service_retry')}
      </Button>
    </Callout>
  );
}
