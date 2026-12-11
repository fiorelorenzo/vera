import { Lock } from 'lucide-react';
import { useLocalize } from '~/hooks';
import { ENTER } from '../ui';
import { Cell, GridRow } from '../models/Grid';
import { PersonCell } from '../PersonMark';
import type { PeopleProfiles } from '../usePeople';
import type { OthersRepo, Repo } from '../useRepos';

/**
 * Who a repository belongs to, in the administrator's table (LOR-943): a personal one by its owners, each with their avatar or initials, and a shared one
 * by the installation, which offers it to roles (the "Offered to" column says which).
 */
export function RepoOwners({
  repo,
  profiles,
  me,
}: {
  repo: Repo | OthersRepo;
  profiles: PeopleProfiles;
  /** The signed-in person's address, to say "(you)" beside it. */
  me?: string;
}) {
  const localize = useLocalize();
  if (repo.owners === undefined) {
    return (
      <p className="text-sm font-medium">
        {localize('com_tenant_settings_repos_owner_installation')}
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-1.5">
      {repo.owners.map((email) => (
        <li key={email}>
          <PersonCell
            email={email}
            profiles={profiles}
            suffix={
              email.toLowerCase() === me?.toLowerCase()
                ? localize('com_tenant_settings_browsers_you')
                : undefined
            }
          />
        </li>
      ))}
    </ul>
  );
}

/**
 * Another person's personal repository: its name and its owners and nothing else, which is all the service tells someone who is not an owner. It
 * has no address, state, access or actions to show, and says why.
 */
export function OthersRepoRow({ repo, profiles }: { repo: OthersRepo; profiles: PeopleProfiles }) {
  const localize = useLocalize();
  return (
    <GridRow columns="reposAll" testId={`repo-${repo.name}`} state="personal" className={ENTER}>
      <Cell label={localize('com_tenant_settings_repos_col_name')}>
        <p className="text-sm font-medium break-words">{repo.name}</p>
      </Cell>
      <Cell label={localize('com_tenant_settings_repos_col_owner')}>
        <RepoOwners repo={repo} profiles={profiles} />
      </Cell>
      <Cell className="md:col-span-5">
        <p className="text-text-secondary flex items-center gap-1.5 text-sm">
          <Lock aria-hidden="true" className="h-4 w-4 shrink-0" />
          <span>{localize('com_tenant_settings_repos_others')}</span>
        </p>
      </Cell>
    </GridRow>
  );
}
