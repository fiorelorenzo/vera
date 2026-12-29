/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * A team's own page (`/teams/:teamId`): its people and its settings. A team that is gone (closed, or one was removed from it)
 * says so and leads back.
 */
import { useEffect, type ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { Button, buttonVariants } from '@librechat/client';
import type { TeamDetail } from '~/data-provider/Teams';
import { teamErrorStatus, useRefreshTeamList, useTeam, useTeamsOff } from '~/data-provider/Teams';
import { PageShell, PageTabs, pageTabId, pageTabPanelId } from '~/components/PageShell';
import { useGetStartupConfig } from '~/data-provider';
import TeamInvitations from './TeamInvitations';
import { useDocumentTitle, useLocalize } from '~/hooks';
import { Loading } from '~/components/Loading';
import { pageTitle } from '~/utils';
import useInviteBatch from './useInviteBatch';
import NotFound from '~/routes/NotFound';
import { roleName } from './model';
import Settings from './Settings';
import TeamMark from './TeamMark';
import People from './People';
import Shared from './Shared';

type Tab = 'people' | 'shared' | 'settings';
const TAB_IDS = 'team';

function Notice({ title, children }: { title: string; children: ReactNode }) {
  return (
    <PageShell title={title} width="reading">
      <div className="flex flex-col items-start gap-3">{children}</div>
    </PageShell>
  );
}

function Team({ detail }: { detail: TeamDetail }) {
  const localize = useLocalize();
  const [params, setParams] = useSearchParams();
  const { data: startup } = useGetStartupConfig();
  const asked = params.get('tab');
  const tab: Tab = asked === 'shared' || asked === 'settings' ? asked : 'people';
  const { team, roles, people } = detail;
  const home = team.kind === 'home';
  /* Held here, so what a sending answered and left in the field survives a look at the other tab. */
  const batch = useInviteBatch(team.id);

  const mine = team.roles.includes('owner')
    ? localize('com_teams_you_own')
    : localize('com_teams_your_roles', {
        roles: team.roles
          .map((key) =>
            roleName(
              roles.find((role) => role.key === key),
              key,
              localize,
            ),
          )
          .join(', '),
      });
  const count = localize('com_teams_people_count', { count: people.length });
  /* The installation's own team names no roles here: its people and roles stay in Settings. */
  const summary = home ? count : `${count}, ${mine}`;

  return (
    <PageShell
      width="wide"
      title={team.name}
      mark={<TeamMark name={team.name} />}
      meta={
        <span className="text-text-secondary min-w-0 truncate text-xs max-md:hidden">
          {summary}
        </span>
      }
    >
      <p className="text-text-secondary mb-3 text-xs md:hidden">{summary}</p>
      <TeamInvitations className="mb-4" />
      <PageTabs<Tab>
        idPrefix={TAB_IDS}
        label={team.name}
        active={tab}
        onChange={(next) => setParams(next === 'people' ? {} : { tab: next }, { replace: true })}
        tabs={[
          { id: 'people', label: localize('com_teams_tab_people') },
          { id: 'shared', label: localize('com_teams_tab_shared') },
          { id: 'settings', label: localize('com_teams_tab_settings') },
        ]}
      />
      {home ? (
        <div className="border-border-light bg-surface-secondary text-text-secondary mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-3 py-2 text-sm">
          <p>{localize('com_teams_home_notice')}</p>
          {startup?.settingsAccess?.read === true ? (
            <Link to="/settings?area=people" className="text-text-primary font-semibold underline">
              {localize('com_teams_home_settings')}
            </Link>
          ) : null}
        </div>
      ) : null}
      <div
        role="tabpanel"
        id={pageTabPanelId(TAB_IDS, tab)}
        aria-labelledby={pageTabId(TAB_IDS, tab)}
      >
        {tab === 'people' ? <People detail={detail} batch={batch} /> : null}
        {tab === 'shared' ? <Shared team={team} /> : null}
        {tab === 'settings' ? <Settings detail={detail} /> : null}
      </div>
    </PageShell>
  );
}

/** A team that is not there for this person: closed, left, or an address that is no team's. */
function Gone() {
  const localize = useLocalize();
  const refresh = useRefreshTeamList();
  /* The list beside the page may still name it. */
  useEffect(() => {
    void refresh();
  }, [refresh]);
  return (
    <Notice title={localize('com_teams_page_title')}>
      <p className="text-text-secondary text-sm">{localize('com_teams_gone')}</p>
      <Link to="/c/new" className={buttonVariants({ variant: 'outline' })}>
        {localize('com_teams_back')}
      </Link>
    </Notice>
  );
}

function TeamRead({ teamId }: { teamId: string }) {
  const localize = useLocalize();
  const query = useTeam(teamId);
  const gone = query.isError && teamErrorStatus(query.error) === 404;
  const { data: startup } = useGetStartupConfig();
  useDocumentTitle(
    pageTitle(query.data?.team.name ?? localize('com_teams_page_title'), startup?.appTitle),
  );

  if (gone) {
    return <Gone />;
  }
  if (query.data) {
    return <Team key={teamId} detail={query.data} />;
  }
  if (query.isError) {
    return (
      <Notice title={localize('com_teams_page_title')}>
        <p role="alert" className="text-text-secondary text-sm">
          {localize('com_teams_unread')}
        </p>
        <Button type="button" variant="outline" onClick={() => void query.refetch()}>
          {localize('com_ui_retry')}
        </Button>
      </Notice>
    );
  }
  return (
    <Notice title={localize('com_teams_page_title')}>
      <Loading label={localize('com_ui_loading')} />
    </Notice>
  );
}

/** What a team's id looks like: anything else names another route or nothing, and is not asked for. */
const TEAM_ID = /^[0-9a-f]{24}$/i;

export default function TeamPage() {
  const { teamId = '' } = useParams();
  const off = useTeamsOff();
  if (off) {
    return <NotFound />;
  }
  return TEAM_ID.test(teamId) ? <TeamRead teamId={teamId} /> : <Gone />;
}
