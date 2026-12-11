import { CircleAlert, CircleCheck, CircleHelp } from 'lucide-react';
import { Logo } from '~/components/Logo';
import { useLocalize } from '~/hooks';
import { cn, formatWhen } from '~/utils';
import { Cell, Grid, GridRow } from '../models/Grid';
import { PersonCell } from '../PersonMark';
import type { PeopleProfiles } from '../usePeople';
import type { SkillSource } from '../useTeamSkills';

const STATE = {
  ok: {
    Icon: CircleCheck,
    tone: 'text-status-success',
    word: 'com_tenant_settings_skills_sources_ok',
  },
  failed: {
    Icon: CircleAlert,
    tone: 'text-status-error',
    word: 'com_tenant_settings_skills_sources_failed',
  },
  none: {
    Icon: CircleHelp,
    tone: 'text-text-secondary',
    word: 'com_tenant_settings_skills_sources_never',
  },
} as const;

/** `owner/repo` of a source's address, as the repository is named. */
const repoOf = (url: string) => url.replace(/^https:\/\/github\.com\//, '');

/**
 * Where the people's external skills come from (LOR-932): each source of each person with its owner, the state of its last fetch and when it ran, and how
 * many skills it put in their library. The skills' names and what they say are the person's own and are not listed. Read only: a source is added, refreshed
 * and removed from the person's own Skills page.
 */
export function SourcesBlock({
  sources,
  people,
  lang,
}: {
  sources: SkillSource[];
  people: PeopleProfiles;
  lang: string;
}) {
  const localize = useLocalize();
  return (
    <Grid
      label={localize('com_tenant_settings_skills_sources_title')}
      columns="sources"
      testId="skill-sources-grid"
      headers={[
        { id: 'source', label: localize('com_tenant_settings_skills_sources_col_source') },
        { id: 'owner', label: localize('com_tenant_settings_browsers_owner') },
        { id: 'state', label: localize('com_tenant_settings_cw_col_state') },
        { id: 'skills', label: localize('com_tenant_settings_skills_sources_col_skills') },
      ]}
    >
      {sources.map((source) => {
        const look = STATE[source.status?.state ?? 'none'];
        return (
          <GridRow
            key={`${source.owner?.email ?? 'nobody'}-${source.id}`}
            columns="sources"
            testId={`skill-source-${source.id}`}
          >
            <Cell label={localize('com_tenant_settings_skills_sources_col_source')}>
              <div className="flex min-w-0 items-start gap-2.5">
                <Logo
                  logo={{ kind: 'catalog', id: 'github' }}
                  name="GitHub"
                  hue="github"
                  size="sm"
                  className="mt-0.5"
                />
                <div className="min-w-0">
                  <span className="block text-sm font-semibold break-all">
                    {repoOf(source.url)}
                  </span>
                  {source.ref ? (
                    <span className="text-text-secondary block text-xs break-all">
                      {source.ref}
                    </span>
                  ) : null}
                </div>
              </div>
            </Cell>
            <Cell label={localize('com_tenant_settings_browsers_owner')}>
              {source.owner ? (
                <PersonCell
                  email={source.owner.email}
                  profiles={{
                    ...people,
                    [source.owner.email.toLowerCase()]: {
                      name:
                        source.owner.name ?? people[source.owner.email.toLowerCase()]?.name ?? null,
                      avatar: people[source.owner.email.toLowerCase()]?.avatar ?? null,
                    },
                  }}
                />
              ) : (
                <span className="text-text-secondary text-sm">
                  {localize('com_tenant_settings_browsers_owner_none')}
                </span>
              )}
            </Cell>
            <Cell label={localize('com_tenant_settings_cw_col_state')}>
              <span className="flex items-center gap-1.5 text-sm font-medium">
                <look.Icon aria-hidden="true" className={cn('h-4 w-4 shrink-0', look.tone)} />
                {localize(look.word)}
              </span>
              {source.status ? (
                <span className="text-text-secondary block text-xs">
                  {localize('com_tenant_settings_skills_sources_when', {
                    when: formatWhen(source.status.at, lang),
                  })}
                </span>
              ) : null}
              {source.status?.state === 'failed' && source.status.error ? (
                <span className="text-text-secondary block text-xs break-words">
                  {source.status.error}
                </span>
              ) : null}
            </Cell>
            <Cell
              label={localize('com_tenant_settings_skills_sources_col_skills')}
              className="text-sm tabular-nums md:text-right"
            >
              {source.skills}
            </Cell>
          </GridRow>
        );
      })}
    </Grid>
  );
}
