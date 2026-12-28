/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * What a team owns, one entry for each kind of thing. Nothing is a team's yet, so the list is empty: whoever makes a kind
 * ownable by a team adds its entry here, and closing a team then hands it over. A team's secrets, once it has any, are an
 * entry too, whose move destroys the team's key.
 */
export interface TeamHolding {
  /** The screens name each kind from this. */
  kind: 'project' | 'artifact' | 'agent' | 'connection' | 'memory';
  count: (teamId: string) => Promise<number>;
  /**
   * Gives everything of the team to the account closing it, private to them, and returns how many it moved. Run before the team
   * is marked closed, and again by the next try when any mover failed, so it moves only what is still the team's.
   */
  move: (teamId: string, toUserId: string) => Promise<number>;
}

export const teamHoldings: TeamHolding[] = [];
