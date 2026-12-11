import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { FolderGit2 } from 'lucide-react';
import { Button, EmptyState } from '@librechat/client';
import { useSearchParams } from 'react-router-dom';
import { useAuthContext, useLocalize } from '~/hooks';
import { JobStatus } from '../JobStatus';
import { AreaIntro, AreaLoading, Block, Callout } from '../ui';
import { problemText } from '../useTenantSettings';
import { isOthers, useRepos } from '../useRepos';
import type { Repo } from '../useRepos';
import { useGithub, useRecheckGithub } from '../useGithub';
import { Grid } from '../models/Grid';
import { PersonFilter, usePersonFilter } from '../PersonFilter';
import { usePeopleProfiles } from '../usePeople';
import { GithubApp } from '../github/GithubApp';
import { GithubNotice } from '../github/GithubNotice';
import { useGithubReturn } from '../github/useGithubReturn';
import { AddRepo } from '../repos/AddRepo';
import { RemoveRepoDialog } from '../repos/RemoveRepoDialog';
import { OthersRepoRow, RepoOwners } from '../repos/Owners';
import { RepoRow } from '../repos/RepoRow';
import type { AreaProps } from './types';

/**
 * The repositories the coding agents work on, whoever's they are (LOR-943): the installation's own, offered to roles, and each person's personal ones, which an
 * administrator sees by name and owner only. Added here, cloned and kept fetched by the installation. Above them, the installation's GitHub app (created and
 * installed on accounts here); each repository says whether the app is on it and what this person can do with it. A person's own GitHub link is not here: it
 * is theirs, on the Repositories tab of their own Connections page (LOR-953).
 */
export default function Repositories(_props: AreaProps) {
  const localize = useLocalize();
  const notice = useGithubReturn();
  const recheck = useRecheckGithub();
  const cameBackFromInstall = notice?.kind === 'installed';
  // Back from GitHub's install page the service's cached "not installed" is stale: it forgets it first, and nothing is read until it has.
  useEffect(() => {
    if (cameBackFromInstall) recheck.mutate();
    // Once: the notice is read when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cameBackFromInstall]);
  const repos = useRepos(!cameBackFromInstall || recheck.isSuccess || recheck.isError);
  const github = useGithub(repos.data?.enabled === true);
  const [params, setParams] = useSearchParams();
  const [removing, setRemoving] = useState<Repo | null>(null);
  /** The status line of the last job this area started (an add or a remove). */
  const [jobId, setJobId] = useState<string | null>(null);
  const people = usePeopleProfiles(true);
  const { user } = useAuthContext();
  /** How many repositories each person owns; the installation's own have no owner and are not counted. */
  const counts = new Map<string, number>();
  for (const repo of repos.data?.repos ?? []) {
    for (const email of repo.owners ?? []) counts.set(email, (counts.get(email) ?? 0) + 1);
  }
  const filter = usePersonFilter(counts);

  // One mark until the list and the installation's app are both read (the app's card has no loader of its own).
  if (repos.isLoading || (repos.data?.enabled === true && github.isLoading)) {
    return <AreaLoading />;
  }
  if (repos.isError || !repos.data) {
    return (
      <Callout tone="error">
        {problemText(repos.error) || localize('com_tenant_settings_unavailable')}
      </Callout>
    );
  }
  const answer = repos.data;
  const intro = (action?: ReactNode) => (
    <AreaIntro
      title={localize('com_tenant_settings_area_repositories')}
      text={localize('com_tenant_settings_area_repositories_text')}
      action={action}
    />
  );
  if (!answer.enabled) {
    return (
      <>
        {intro()}
        <Callout tone="info">{answer.reason || localize('com_tenant_settings_repos_off')}</Callout>
      </>
    );
  }

  const leaveAdd = () =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        for (const name of ['add', 'step', 'repo', 'access', 'via', 'only']) next.delete(name);
        return next;
      },
      { replace: false },
    );
  if (params.get('add') === '1' && answer.canAdd) {
    return (
      <AddRepo
        answer={answer}
        onClose={leaveAdd}
        onDone={(job) => {
          if (job) setJobId(job.id);
          leaveAdd();
        }}
      />
    );
  }

  const startAdd = () =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set('add', '1');
        next.set('step', 'address');
        return next;
      },
      { replace: false },
    );
  const addButton = (
    <div className="flex flex-col gap-1.5 sm:items-end">
      <Button
        type="button"
        className="min-h-11"
        disabled={!answer.canAdd}
        aria-describedby={answer.canAdd ? undefined : 'repos-cannot-add'}
        onClick={startAdd}
      >
        {localize('com_tenant_settings_repos_add')}
      </Button>
      {answer.canAdd ? null : (
        <p id="repos-cannot-add" className="text-text-secondary text-xs">
          {localize('com_tenant_settings_repos_cannot_add')}
        </p>
      )}
    </div>
  );
  const unsure =
    !answer.statusKnown && answer.repos.some((repo) => !isOthers(repo) && repo.state === 'unknown');
  const shown =
    filter.person === ''
      ? answer.repos
      : answer.repos.filter((repo) => repo.owners?.includes(filter.person));

  return (
    <>
      {intro(addButton)}
      {jobId ? (
        <div className="mb-4">
          <JobStatus id={jobId} />
        </div>
      ) : null}
      {notice ? <GithubNotice notice={notice} /> : null}
      <GithubApp
        answer={github.data}
        checking={github.isFetching || recheck.isLoading}
        error={github.error}
        onCheck={() => recheck.mutate()}
      />
      <Block title={localize('com_tenant_settings_repos_list_title')}>
        {unsure ? (
          <Callout tone="info" className="mb-4">
            {localize('com_tenant_settings_repos_status_unknown')}
          </Callout>
        ) : null}
        {filter.offered ? (
          <PersonFilter
            label={localize('com_tenant_settings_repos_filter')}
            all={localize('com_tenant_settings_filter_all', { count: answer.repos.length })}
            counts={counts}
            person={filter.person}
            onChange={filter.setPerson}
            profiles={people}
          />
        ) : null}
        {answer.repos.length === 0 ? (
          <EmptyState
            icon={FolderGit2}
            title={localize('com_tenant_settings_repos_empty_title')}
            description={localize('com_tenant_settings_repos_empty')}
          />
        ) : (
          <Grid
            label={localize('com_tenant_settings_area_repositories')}
            columns="reposAll"
            testId="repos-grid"
            headers={[
              { id: 'name', label: localize('com_tenant_settings_repos_col_name') },
              { id: 'owner', label: localize('com_tenant_settings_repos_col_owner') },
              { id: 'state', label: localize('com_tenant_settings_repos_col_state') },
              { id: 'offered', label: localize('com_tenant_settings_repos_col_offered') },
              { id: 'app', label: localize('com_tenant_settings_repos_col_app') },
              { id: 'you', label: localize('com_tenant_settings_repos_col_you') },
              { id: 'actions', label: localize('com_tenant_settings_repos_col_actions') },
            ]}
          >
            {shown.map((repo) =>
              isOthers(repo) ? (
                <OthersRepoRow key={repo.name} repo={repo} profiles={people} />
              ) : (
                <RepoRow
                  key={repo.name}
                  repo={repo}
                  hasApp={answer.githubApp}
                  installUrl={github.data?.app?.installUrl ?? null}
                  statusKnown={answer.statusKnown}
                  onRetry={() => void repos.refetch()}
                  onRemove={() => setRemoving(repo)}
                  roles={answer.roles.map((role) => role.name)}
                  canChange={answer.canAdd}
                  returnTo="settings"
                  owner={<RepoOwners repo={repo} profiles={people} me={user?.email} />}
                  onJob={(job) => {
                    if (job) setJobId(job.id);
                  }}
                />
              ),
            )}
          </Grid>
        )}
      </Block>
      {removing ? (
        <RemoveRepoDialog
          repo={removing}
          onClose={() => setRemoving(null)}
          onDone={(job) => {
            if (job) setJobId(job.id);
          }}
        />
      ) : null}
    </>
  );
}
