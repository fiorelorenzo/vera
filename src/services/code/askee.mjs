// Who a run's question goes to (docs/develop/servers/code.md, "Who is asked"): the person who delegated the card, on their own devices, while the card's
// installation still lists them and Vera knows which user they are; else the owner. A question that needs a right they lack is the owner's, and says so.

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./store.mjs").createStore>} deps.store
 * @param {{ id: string, delegators?: { email?: string, person?: string }[] }[]} deps.installations
 * @param {string} [deps.owner]
 * @param {(email: string) => string | null} [deps.userIdOf] - the head user of an address, where the tenant says it.
 * @param {(email: string) => boolean} [deps.mayPublish]
 * @param {(who: string) => string} deps.why - what the owner is told of a question that is not theirs by delegation.
 */
export function createAskee({ store, installations, owner, userIdOf = () => null, mayPublish = () => false, why }) {
  const lower = (email) => String(email ?? "").toLowerCase();
  /** A person's machines ask the head in their name, so a runner of theirs says which user they are. */
  const userOf = (email) => {
    const [runner] = Object.entries(store.state.reports).find(([, report]) => lower(report.person) === lower(email)) ?? [];
    return runner?.includes("/") ? runner.slice(0, runner.indexOf("/")) : userIdOf(email);
  };

  return {
    userOf,
    /**
     * `{ userId, note?, forOwner? }`: `forOwner` says the question is the owner's, asked under the owner's user id. Where the installation
     * knows none there is no `userId`, and the question is refused where it is written.
     *
     * @param {{ person?: string, installation: string }} card
     * @param {{ publishing?: boolean }} [needs]
     */
    of({ person, installation }, { publishing = false } = {}) {
      const who = lower(person);
      const theOwner = () => {
        const userId = userOf(lower(owner));
        return { ...(userId ? { userId } : {}), forOwner: true };
      };
      if (!who || who === lower(owner)) return theOwner();
      const listed = installations.find(({ id }) => id === installation)?.delegators?.some((each) => lower(each.person ?? each.email) === who);
      const userId = listed ? userOf(who) : null;
      if (!userId) return theOwner();
      return publishing && !mayPublish(who) ? { ...theOwner(), note: why(who) } : { userId };
    },
  };
}
