import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';

/** Where the preview of a model's page would be: it runs on a press, never by itself, since it can contact any site. */
export default function HeldPage({ source, onRun }: { source: string; onRun: () => void }) {
  const localize = useLocalize();
  return (
    <div data-testid="held-page" className="flex h-full w-full flex-col items-start gap-3 p-3">
      <Button
        type="button"
        variant="outline"
        size="roomy"
        className="h-auto max-w-full shrink-0 text-start whitespace-normal"
        onClick={onRun}
      >
        {localize('com_ui_run_page')}
      </Button>
      <pre className="text-text-secondary w-full flex-1 overflow-auto font-mono text-xs whitespace-pre-wrap">
        {source}
      </pre>
    </div>
  );
}
