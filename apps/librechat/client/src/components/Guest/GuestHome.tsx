import { FileImage } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Button } from '@librechat/client';
import { Loading } from '~/components/Loading';
import Passkeys from '~/components/Nav/SettingsTabs/Account/Passkeys';
import { useGetStartupConfig } from '~/data-provider';
import { usePublishedArtifacts } from '~/components/PublishedArtifacts/usePublishedArtifacts';
import { useLocalize } from '~/hooks';
import useLang from '~/hooks/useLang';
import { formatDay } from '~/utils/format';

/**
 * TENANT-ONLY (`docs/administer/multi-user.md`, "Guests"). What a guest sees when it signs in with no address to go back to: the artifacts that were shared with it by name, and a
 * line saying that a shared chat is opened by the link it came with (the head lists no chats for a guest: a chat is a link). Nothing else of the app is its own.
 */
export default function GuestHome() {
  const localize = useLocalize();
  const lang = useLang();
  const { data, isLoading, isError, refetch } = usePublishedArtifacts();
  const { data: startupConfig } = useGetStartupConfig();
  const items = data?.items ?? [];
  return (
    <div className="flex flex-col gap-4" data-testid="guest-home">
      <h1 className="text-xl font-semibold">{localize('com_guest_home_title')}</h1>
      <p className="text-text-secondary text-sm">{localize('com_guest_home_chats')}</p>

      <h2 className="text-text-primary mt-2 text-base font-semibold">
        {localize('com_guest_home_artifacts')}
      </h2>
      {isLoading ? <Loading label={localize('com_artifacts_loading')} /> : null}
      {isError ? (
        <div role="alert" className="text-status-error flex flex-col items-start gap-3 text-sm">
          <p>{localize('com_artifacts_error')}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => refetch()}>
            {localize('com_artifacts_retry')}
          </Button>
        </div>
      ) : null}
      {data != null && items.length === 0 ? (
        <div
          data-testid="guest-home-empty"
          className="bg-surface-secondary flex flex-col items-center rounded-2xl px-6 py-12 text-center"
        >
          <FileImage className="text-text-secondary size-7" aria-hidden="true" />
          <p className="text-text-secondary mt-2 max-w-sm text-sm">
            {localize('com_guest_home_empty')}
          </p>
        </div>
      ) : null}
      {items.length > 0 ? (
        <ul data-testid="guest-home-artifacts" className="flex flex-col">
          {items.map((item) => (
            <li key={item.slug} className="border-border-light border-b last:border-b-0">
              <Link
                to={`/guest/artifacts/${item.slug}`}
                data-testid={`guest-artifact-${item.slug}`}
                className="hover:bg-surface-hover flex min-h-14 flex-col justify-center gap-0.5 rounded-lg px-2 py-2 no-underline"
              >
                <span className="text-text-primary text-sm font-medium">{item.title}</span>
                <span className="text-text-secondary text-xs">
                  {[item.project, formatDay(item.createdAt, lang)].filter(Boolean).join(' · ')}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {startupConfig?.passkeyLoginEnabled === true ? (
        <div data-testid="guest-passkeys" className="border-border-light mt-2 border-t pt-4">
          <Passkeys />
        </div>
      ) : null}
    </div>
  );
}
