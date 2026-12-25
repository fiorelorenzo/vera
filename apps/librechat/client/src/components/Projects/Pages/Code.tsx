import { useRecoilValue } from 'recoil';
import { X } from 'lucide-react';
import { Button } from '@librechat/client';
import type { ProjectRepository } from '~/data-provider';
import type { TranslationKeys } from '~/hooks';
import {
  useProjectRepositoriesQuery,
  useGithubStatusQuery,
  useUnlinkRepository,
  useGithubSignOut,
} from '~/data-provider';
import { useLocalize } from '~/hooks';
import { formatDay } from '~/utils';
import store from '~/store';

const PAUSED: Record<NonNullable<ProjectRepository['reason']>, TranslationKeys> = {
  'lost-access': 'com_ui_project_code_paused_access',
  'not-installed': 'com_ui_project_code_paused_installed',
  gone: 'com_ui_project_code_paused_gone',
  archived: 'com_ui_project_code_paused_archived',
};

/**
 * The repositories the project links, as every member sees them: branch, folder and when each last changed, or why one is paused.
 * A project that links none shows nothing: the first is linked from the project's menu.
 */
export default function Code({
  projectId,
  onLink,
}: {
  projectId: string;
  /** Opens the dialog, on a link to make again or on a new one. */
  onLink: (again?: ProjectRepository) => void;
}) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const { data } = useProjectRepositoriesQuery(projectId, true);
  const linked = (data?.repositories.length ?? 0) > 0;
  const status = useGithubStatusQuery(linked && data?.canLink === true);
  const unlink = useUnlinkRepository(projectId);
  const signOut = useGithubSignOut();

  if (!data || !linked) {
    return null;
  }
  const { repositories, canLink } = data;
  const account = status.data?.account;

  return (
    <section aria-labelledby="project-code-heading" className="min-w-0">
      <div className="flex items-center justify-between gap-2">
        <h2 id="project-code-heading" className="text-text-primary text-sm font-semibold">
          {localize('com_ui_project_code')}
        </h2>
        {canLink ? (
          <Button type="button" variant="ghost" size="sm" onClick={() => onLink()}>
            {localize('com_ui_project_code_add')}
          </Button>
        ) : null}
      </div>
      <ul className="border-border-light divide-border-light mt-1 divide-y rounded-xl border">
        {repositories.map((repository) => {
          const about = [
            repository.branch,
            repository.folder,
            repository.lastCommit
              ? localize('com_ui_project_code_changed', {
                  date: formatDay(repository.lastCommit.at, lang),
                })
              : undefined,
          ].filter(Boolean);
          return (
            <li key={repository.id} className="flex min-w-0 items-start gap-2 px-3 py-2">
              <div className="min-w-0 flex-1">
                <a
                  href={`https://github.com/${repository.fullName}`}
                  target="_blank"
                  rel="noreferrer"
                  className="text-text-primary text-sm font-medium wrap-anywhere no-underline hover:underline"
                >
                  {repository.fullName}
                </a>
                <p className="text-text-secondary text-xs wrap-anywhere">{about.join(' · ')}</p>
                {repository.state === 'paused' ? (
                  <p className="text-text-primary mt-1 text-xs">
                    {localize(PAUSED[repository.reason ?? 'lost-access'])}
                  </p>
                ) : null}
                {repository.checked === false ? (
                  <p className="text-text-secondary mt-1 text-xs">
                    {localize('com_ui_project_code_unchecked')}
                  </p>
                ) : null}
                {canLink && repository.state === 'paused' ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="mt-2"
                    onClick={() => onLink(repository)}
                  >
                    {localize('com_ui_project_code_again')}
                  </Button>
                ) : null}
              </div>
              {canLink ? (
                <Button
                  type="button"
                  variant="section-action"
                  size="icon-xs"
                  aria-label={localize('com_ui_project_code_unlink', { name: repository.fullName })}
                  disabled={unlink.isLoading}
                  onClick={() => unlink.mutate(repository.id)}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {account ? (
        <div className="text-text-secondary mt-1 flex items-center justify-between gap-2 text-xs">
          <span className="min-w-0 wrap-anywhere">
            {localize('com_ui_project_code_signed_in', { login: account.login })}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={signOut.isLoading}
            onClick={() => signOut.mutate()}
          >
            {localize('com_ui_project_code_sign_out')}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
