import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import type { TChatProject } from 'librechat-data-provider';
import TeamMark from '~/components/Teams/TeamMark';
import { useTeams } from '~/data-provider/Teams';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export type ProjectGroup = {
  key: string;
  /** Unset where the list is not grouped at all. */
  label?: string;
  /** The team it is given to, whose page the heading opens. */
  teamId?: string;
  projects: TChatProject[];
};

/**
 * TENANT-ONLY: projects under whose they are: the person's own, then each of their teams with what was given to it, then what was
 * shared with them by name or role. Each project appears once. `grouped` is the server's word that some project of the person is
 * given to a team, loaded or not, so that loading more never changes how the list is laid out; without it, one group with no
 * heading: the list as it was.
 */
export default function useProjectGroups(
  projects: TChatProject[],
  grouped: boolean,
  /** What the person's own are called where the list stands. */
  yours: 'com_ui_your_projects' | 'com_ui_projects_yours',
): ProjectGroup[] {
  const localize = useLocalize();
  const teams = useTeams()?.teams;
  return useMemo(() => {
    const names = new Map(teams?.map((team) => [team.id, team.name]));
    const teamOf = (project: TChatProject) =>
      project.team != null && names.has(project.team) ? project.team : undefined;
    if (!grouped || names.size === 0) {
      return [{ key: 'all', projects }];
    }
    const mine: ProjectGroup = {
      key: 'mine',
      label: localize(yours),
      projects: [],
    };
    const shared: ProjectGroup = {
      key: 'shared',
      label: localize('com_ui_projects_shared_with_me'),
      projects: [],
    };
    const given = new Map<string, ProjectGroup>(
      [...names].map(([id, name]) => [id, { key: id, teamId: id, label: name, projects: [] }]),
    );
    for (const project of projects) {
      const team = teamOf(project);
      if (team != null) {
        given.get(team)?.projects.push(project);
      } else {
        (project.access ? shared : mine).projects.push(project);
      }
    }
    return [mine, ...given.values(), shared].filter((group) => group.projects.length > 0);
  }, [projects, grouped, yours, teams, localize]);
}

export function ProjectGroupHeading({
  group,
  onNavigate,
  className,
}: {
  group: ProjectGroup;
  onNavigate?: () => void;
  className?: string;
}) {
  const text = 'text-text-secondary truncate text-xs font-semibold';
  return (
    <h3 className={cn('flex min-h-8 items-center gap-2', className)}>
      {group.teamId != null ? (
        <Link
          to={`/teams/${group.teamId}?tab=shared`}
          onClick={() => onNavigate?.()}
          className="focus-visible:ring-text-primary flex min-w-0 items-center gap-2 rounded-md no-underline outline-hidden hover:underline focus-visible:ring-2 max-md:min-h-11"
        >
          <TeamMark name={group.label ?? ''} className="size-5" />
          <span className={text}>{group.label}</span>
        </Link>
      ) : (
        <span className={text}>{group.label}</span>
      )}
    </h3>
  );
}
