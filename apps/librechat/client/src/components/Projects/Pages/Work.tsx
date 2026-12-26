import { useState } from 'react';
import { useRecoilValue } from 'recoil';
import { Link2, X } from 'lucide-react';
import { Button } from '@librechat/client';
import type { ProjectWorkLink } from '~/data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import { useProjectWorkQuery, useUnlinkTrackerProject, useGithubSignIn } from '~/data-provider';
import LinkWorkDialog from './LinkWorkDialog';
import { formatDay } from '~/utils';
import { useLocalize } from '~/hooks';
import { useAccountAllowed } from '~/hooks/Nav/useTenantSections';
import store from '~/store';

const HEALTH: Record<string, TranslationKeys> = {
  onTrack: 'com_ui_project_health_on_track',
  atRisk: 'com_ui_project_health_at_risk',
  offTrack: 'com_ui_project_health_off_track',
};

const STATE: Record<Exclude<ProjectWorkLink['state'], 'ok'>, TranslationKeys> = {
  no_access: 'com_ui_project_work_no_access',
  needs_sign_in: 'com_ui_project_work_sign_in',
  error: 'com_ui_project_work_error',
};

function Update({ update }: { update: NonNullable<ProjectWorkLink['update']> }) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const about = [
    update.health && HEALTH[update.health] ? localize(HEALTH[update.health]) : update.health,
    update.at ? formatDay(update.at, lang) : undefined,
    update.author,
  ].filter(Boolean);
  return (
    <details className="border-border-light mt-1 border-s-2 ps-2">
      <summary className="text-text-secondary cursor-pointer text-xs">
        {localize('com_ui_project_work_update', { about: about.join(' · ') })}
      </summary>
      <p className="text-text-primary mt-1 text-xs wrap-anywhere whitespace-pre-wrap">
        {update.body}
      </p>
    </details>
  );
}

function Items({ link }: { link: ProjectWorkLink }) {
  const localize = useLocalize();
  const items = link.items ?? [];
  if (items.length === 0) {
    return (
      <p className="text-text-secondary mt-1 text-xs">{localize('com_ui_project_work_none')}</p>
    );
  }
  return (
    <ul className="divide-border-light mt-1 divide-y">
      {items.map((item) => (
        <li key={item.key} className="flex min-w-0 items-baseline gap-2 py-1.5 text-sm">
          <span className="text-text-secondary shrink-0 text-xs tabular-nums">{item.key}</span>
          {item.url ? (
            <a
              href={item.url}
              target="_blank"
              rel="noreferrer"
              className="text-text-primary min-w-0 flex-1 font-normal wrap-anywhere no-underline hover:underline"
            >
              {item.title}
            </a>
          ) : (
            <span className="text-text-primary min-w-0 flex-1 wrap-anywhere">{item.title}</span>
          )}
          <span className="text-text-secondary shrink-0 text-xs">{item.status}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * The open work of the tracker projects this project links, as the person's own connector answers it now, with the latest update
 * of each. Where the person has no tracker connected and the project links none, it renders `empty` alone.
 */
export default function Work({
  projectId,
  empty = null,
  readOnly,
}: {
  projectId: string;
  empty?: ReactNode;
  /** The project is shared with the person: its links are the owner's. */
  readOnly?: boolean;
}) {
  const localize = useLocalize();
  const [isLinking, setIsLinking] = useState(false);
  const { data, isError } = useProjectWorkQuery(projectId);
  const unlink = useUnlinkTrackerProject(projectId);
  const signIn = useGithubSignIn();
  const mayConnect = useAccountAllowed('github');

  if (isError) {
    return (
      <p className="text-text-secondary text-sm">{localize('com_ui_project_work_unavailable')}</p>
    );
  }
  if (!data) {
    return null;
  }
  if (data.links.length === 0 && data.connectors.length === 0) {
    return <>{empty}</>;
  }
  /** GitHub is no connector of the person's: a member is offered none, and reads its name all the same. */
  const title = (server: string) =>
    data.connectors.find((c) => c.server === server)?.title ??
    (server === 'github' ? 'GitHub' : server);

  return (
    <section aria-labelledby="project-work-heading" className="min-w-0">
      <div className="flex items-center justify-between gap-2">
        <h2 id="project-work-heading" className="text-text-primary text-sm font-semibold">
          {localize('com_ui_project_work')}
        </h2>
        {data.connectors.length > 0 ? (
          <Button type="button" variant="ghost" size="sm" onClick={() => setIsLinking(true)}>
            <Link2 className="size-4" aria-hidden="true" />
            {localize('com_ui_project_work_link')}
          </Button>
        ) : null}
      </div>
      {data.links.length === 0 ? (
        <p className="text-text-secondary text-xs">{localize('com_ui_project_work_empty')}</p>
      ) : null}
      {data.links.map((link, index) => (
        <div key={`${link.server}/${link.id ?? index}`} className="mt-2">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="text-text-primary min-w-0 flex-1 text-sm font-medium wrap-anywhere">
              {link.name}
              <span className="text-text-secondary ms-2 text-xs font-normal">
                {title(link.server)}
              </span>
            </h3>
            {readOnly ? null : (
              <Button
                type="button"
                variant="section-action"
                size="icon-xs"
                aria-label={localize('com_ui_project_work_unlink', { name: link.name ?? '' })}
                disabled={unlink.isLoading}
                onClick={() => unlink.mutate({ server: link.server, id: link.id ?? '' })}
              >
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            )}
          </div>
          {link.state === 'ok' ? (
            <>
              {link.update ? <Update update={link.update} /> : null}
              <Items link={link} />
              {link.more ? (
                <p className="text-text-secondary text-xs">
                  {localize('com_ui_project_work_more')}
                </p>
              ) : null}
            </>
          ) : (
            <p className="text-text-secondary mt-1 text-xs">
              {localize(STATE[link.state], { connector: title(link.server) })}
            </p>
          )}
          {mayConnect && link.kind === 'github' && link.state === 'needs_sign_in' ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-2"
              disabled={signIn.isLoading}
              onClick={() => signIn.mutate(`/projects/${projectId}`)}
            >
              {localize('com_ui_project_code_sign_in')}
            </Button>
          ) : null}
        </div>
      ))}
      <LinkWorkDialog
        projectId={projectId}
        connectors={data.connectors}
        open={isLinking}
        onOpenChange={setIsLinking}
      />
    </section>
  );
}
