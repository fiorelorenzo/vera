import { useState } from 'react';
import type { ReactNode } from 'react';
import { FolderGit2 } from 'lucide-react';
import { Button, EmptyState } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { AreaLoading, Block, Callout } from '~/components/TenantSettings/ui';
import { Grid } from '~/components/TenantSettings/models/Grid';
import { problemText } from '~/components/TenantSettings/useTenantSettings';
import { isOthers, useRepos } from '~/components/TenantSettings/useRepos';
import type { JobRef, OthersRepo, Repo } from '~/components/TenantSettings/useRepos';
import { useGithub } from '~/components/TenantSettings/useGithub';
import { GithubNotice } from '~/components/TenantSettings/github/GithubNotice';
import { YourGithub } from '~/components/TenantSettings/github/YourGithub';
import { useGithubReturn } from '~/components/TenantSettings/github/useGithubReturn';
import { RepoPicker } from '~/components/TenantSettings/repos/RepoPicker';
import { RemoveRepoDialog } from '~/components/TenantSettings/repos/RemoveRepoDialog';
import { RepoRow } from '~/components/TenantSettings/repos/RepoRow';

/** The repositories a person's own page lists: theirs, and the shared ones they are offered. Another person's personal ones are never theirs to see. */
export function rowsOf(repos: Array<Repo | OthersRepo>) {
  const own: Repo[] = [];
  const shared: Repo[] = [];
  for (const repo of repos) {
    if (isOthers(repo)) continue;
    if (repo.mine === true) own.push(repo);
    else if (repo.owners === undefined) shared.push(repo);
  }
  return { own, shared };
}

const HEADERS = [
  ['name', 'com_tenant_settings_repos_col_name'],
  ['state', 'com_tenant_settings_repos_col_state'],
  ['offered', 'com_tenant_settings_repos_col_offered'],
  ['app', 'com_tenant_settings_repos_col_app'],
  ['you', 'com_tenant_settings_repos_col_you'],
  ['actions', 'com_tenant_settings_repos_col_actions'],
] as const;

/**
 * The Repositories tab of the person's Connections page (LOR-942): their own GitHub on top (it comes back here), the repositories that are theirs, each
 * with Remove, the shared ones the installation offers them (an administrator keeps those, so nothing to remove), and Add repositories, which opens the
 * picker over what their GitHub says they can push to. The service decides who sees and may do what; this draws what it answers.
 */
export function RepositoriesTab({ onJob }: { onJob: (id: string) => void }) {
  const localize = useLocalize();
  const notice = useGithubReturn();
  const repos = useRepos(true);
  const github = useGithub(repos.data?.enabled === true);
  const [removing, setRemoving] = useState<Repo | null>(null);
  const [picking, setPicking] = useState(false);
  const heard = (job?: JobRef) => {
    if (job) onJob(job.id);
  };

  if (repos.isLoading) return <AreaLoading />;
  if (repos.isError || !repos.data) {
    return (
      <Callout tone="error">
        {problemText(repos.error) || localize('com_tenant_settings_unavailable')}
      </Callout>
    );
  }
  const answer = repos.data;
  if (!answer.enabled) {
    return (
      <Callout tone="info">{answer.reason || localize('com_tenant_settings_repos_off')}</Callout>
    );
  }
  const { own, shared } = rowsOf(answer.repos);
  const addButton = (
    <Button
      type="button"
      className="min-h-11"
      disabled={!answer.canAdd}
      onClick={() => setPicking(true)}
    >
      {localize('com_connections_repos_add')}
    </Button>
  );
  const grid = (rows: Repo[], offered: boolean, label: string) => (
    <Grid
      label={label}
      columns="repos"
      testId={offered ? 'repos-shared-grid' : 'repos-grid'}
      headers={HEADERS.map(([id, key]) => ({ id, label: localize(key) }))}
    >
      {rows.map((repo) => (
        <RepoRow
          key={repo.name}
          repo={repo}
          hasApp={answer.githubApp}
          installUrl={github.data?.app?.installUrl ?? null}
          statusKnown={answer.statusKnown}
          onRetry={() => void repos.refetch()}
          onRemove={() => setRemoving(repo)}
          roles={[]}
          canChange={false}
          offered={offered}
          returnTo="connections"
          onJob={heard}
        />
      ))}
    </Grid>
  );
  const answered = github.data;
  let yours: ReactNode = null;
  if (answered?.enabled && answered.canConnect) {
    yours = answered.app ? (
      <YourGithub answer={answered} returnTo="connections" />
    ) : (
      <Callout tone="info" icon>
        {localize('com_connections_repos_no_app')}
      </Callout>
    );
  }

  return (
    <>
      {notice ? <GithubNotice notice={notice} /> : null}
      {yours ? (
        <Block
          title={localize('com_tenant_github_me_title')}
          help={localize('com_tenant_github_me_help')}
        >
          {yours}
        </Block>
      ) : null}
      <Block
        title={localize('com_connections_repos_title')}
        help={localize('com_connections_repos_help')}
        action={own.length > 0 ? addButton : undefined}
      >
        {own.length === 0 ? (
          <EmptyState
            icon={FolderGit2}
            title={localize('com_tenant_settings_repos_empty_title')}
            description={localize('com_connections_repos_empty')}
            action={addButton}
          />
        ) : (
          grid(own, false, localize('com_connections_repos_title'))
        )}
      </Block>
      {shared.length > 0 ? (
        <Block
          title={localize('com_connections_repos_shared_title')}
          help={localize('com_connections_repos_shared_help')}
        >
          {grid(shared, true, localize('com_connections_repos_shared_title'))}
        </Block>
      ) : null}
      {removing ? (
        <RemoveRepoDialog repo={removing} onClose={() => setRemoving(null)} onDone={heard} />
      ) : null}
      <RepoPicker open={picking} onClose={() => setPicking(false)} onAdded={heard} />
    </>
  );
}
