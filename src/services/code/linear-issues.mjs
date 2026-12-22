// The Linear adapter's part for the cards a run finds (`findings.mjs`, `tracker.mjs` is the contract): read what a new card takes from the card
// it was found on, search the open cards, create one, and relate two.
import { TrackerError } from "./tracker.mjs";

const CLOSED = new Set(["completed", "canceled", "duplicate"]);
const label = ({ id, name, parent }) => ({ id, name, group: parent?.name ?? null });

/** @param {(query: string, variables?: object) => Promise<any>} call - `linear.mjs`'s request. */
export function linearIssues(call) {
  const issue = async (id) => (await call("query($id: ID!) { issues(filter: { id: { eq: $id } }) { nodes { id identifier title url } } }", { id })).issues.nodes[0] ?? null;

  return {
    async readSource(cardId) {
      const { issue: source } = await call("query($id: String!) { issue(id: $id) { identifier url team { id issueEstimationType } project { id } projectMilestone { id } labels { nodes { id name parent { name } } } } }", { id: cardId });
      const { issueLabels } = await call("query($team: ID!) { issueLabels(first: 250, filter: { or: [{ team: { id: { eq: $team } } }, { team: { null: true } }] }) { nodes { id name parent { name } } } }", { team: source.team.id });
      return {
        identifier: source.identifier,
        url: source.url,
        teamId: source.team.id,
        estimates: source.team.issueEstimationType !== "notUsed",
        projectId: source.project?.id ?? null,
        milestoneId: source.projectMilestone?.id ?? null,
        labels: source.labels.nodes.map(label),
        teamLabels: issueLabels.nodes.map(label),
      };
    },

    /** The open cards of the team that the words of `title` find. */
    async searchIssues({ teamId, title }) {
      const { searchIssues } = await call("query($term: String!, $team: String) { searchIssues(term: $term, teamId: $team, first: 20) { nodes { id identifier title url archivedAt state { type } } } }", { term: title, team: teamId });
      return searchIssues.nodes.filter((found) => !found.archivedAt && !CLOSED.has(found.state.type)).map(({ id, identifier, title: of, url }) => ({ id, identifier, title: of, url }));
    },

    /** Creates the card under `id`, or answers the one already there under it, so a second try makes no second card. */
    async createIssue(input) {
      const known = await issue(input.id);
      if (known) return known;
      const { issueCreate } = await call("mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier title url } } }", { input });
      if (!issueCreate.issue) throw new TrackerError("transient", "Linear created no card");
      return issueCreate.issue;
    },

    /** The outbox's `relate`: the source card (`card`) and `other` are related. */
    relate: ({ id, card, other }) => call("mutation($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { success } }", { input: { id, issueId: card, relatedIssueId: other, type: "related" } }),
  };
}
