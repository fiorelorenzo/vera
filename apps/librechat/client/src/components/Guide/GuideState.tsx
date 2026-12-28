import { Button } from '@librechat/client';
import { Loading } from '~/components/Loading';
import { useLocalize } from '~/hooks';

/** TENANT-ONLY. What stands where a page will: the loader, or what went wrong and the way out. */
export default function GuideState({
  loading,
  failed,
  onRetry,
}: {
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
}) {
  const localize = useLocalize();
  if (loading) {
    return <Loading label={localize('com_guide_loading')} />;
  }
  return (
    <div role="alert" className="text-text-secondary text-sm">
      <p>{localize(failed ? 'com_guide_failed' : 'com_guide_missing')}</p>
      {failed ? (
        <Button type="button" variant="outline" className="mt-3 min-h-11" onClick={onRetry}>
          {localize('com_ui_retry')}
        </Button>
      ) : null}
    </div>
  );
}
