import { Button } from '@librechat/client';
import { useChangePictureSite, usePictureSites } from '~/components/Chat/Surface/sites';
import { useLocalize } from '~/hooks';

/** TENANT-ONLY. Settings, Data and privacy: the sites whose pictures a card shows this person without asking, each with a remove. */
export default function PictureSites() {
  const localize = useLocalize();
  const { data, isError } = usePictureSites();
  const change = useChangePictureSite();
  const sites = data?.sites;

  return (
    <div className="flex flex-col gap-2">
      <div>
        <div className="text-text-primary text-sm">{localize('com_ui_picture_sites')}</div>
        <p className="text-text-secondary text-xs">{localize('com_ui_picture_sites_text')}</p>
      </div>
      {isError && (
        <p role="alert" className="text-text-primary text-xs">
          {localize('com_ui_picture_sites_unavailable')}
        </p>
      )}
      {sites?.length === 0 && (
        <p className="text-text-secondary text-xs">{localize('com_ui_picture_sites_none')}</p>
      )}
      {sites != null && sites.length > 0 && (
        <ul className="divide-border-light flex flex-col divide-y">
          {sites.map((site) => (
            <li key={site} className="flex min-h-11 items-center justify-between gap-3">
              <span className="text-text-primary min-w-0 text-sm [overflow-wrap:anywhere]">
                {site}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={change.isLoading}
                aria-label={localize('com_ui_picture_sites_remove', { 0: site })}
                onClick={() => change.mutate({ site, keep: false })}
              >
                {localize('com_ui_remove')}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {change.isError && (
        <p role="alert" className="text-text-primary text-xs">
          {localize('com_ui_surface_site_failed')}
        </p>
      )}
    </div>
  );
}
