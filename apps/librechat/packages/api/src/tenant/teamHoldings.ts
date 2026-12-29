/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * What a team owns, one entry for each kind of thing: whoever makes a kind ownable by a team adds its entry here, and closing
 * a team then hands it over. A team's secrets, once it has any, are an entry too, whose move destroys the team's key.
 */
import type { TeamProjectMethods } from '@librechat/data-schemas';

export interface TeamHolding {
  /** The screens name each kind from this. */
  kind: 'project' | 'artifact' | 'agent' | 'connection' | 'memory';
  count: (teamId: string) => Promise<number>;
  /**
   * Gives everything of the team to the account closing it, private to them, and returns how many it moved. With nobody
   * closing it (`null`: its last person, `goneId`, is being erased) nothing passes to another person. Run before the team is
   * marked closed, and again by the next try when any mover failed, so it moves only what is still the team's.
   */
  move: (teamId: string, toUserId: string | null, goneId?: string) => Promise<number>;
}

export function createTeamHoldings(
  deps: Pick<TeamProjectMethods, 'countTeamProjects' | 'releaseTeamProjects'>,
): TeamHolding[] {
  return [
    {
      kind: 'project',
      count: (teamId) => deps.countTeamProjects(teamId),
      move: (teamId, toUserId, goneId) => deps.releaseTeamProjects(teamId, toUserId, goneId),
    },
  ];
}
