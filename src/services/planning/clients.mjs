// What the planning service asks of the two services it works with, both on this machine: the head, to run the turn a
// plan goes on with, and Vera Code's service, the one holder of the trackers' tokens, to file the cards of a plan.
const TIMEOUT_MS = 30_000;

const post = (url, key, body) =>
  fetch(url, { method: "POST", headers: { authorization: `Bearer ${key()}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });

/** The head's `POST /api/tenant/plan-turn`: admits a round's turn once and says where it stands. */
export function headTurns({ url, key }) {
  return async (turn) => {
    const answer = await post(`${url}/api/tenant/plan-turn`, key, turn);
    if (!answer.ok) throw new Error(`the head answered ${answer.status}`);
    return answer.json();
  };
}

/** Vera Code's `plan-beside` and `plan-card` (`code/head-api.mjs`). */
export function codeFiling({ url, key }) {
  return {
    /** Why the cards cannot be filed beside this one, or null. */
    async check(email, beside, cards) {
      const answer = await post(`${url}/head/plan-beside`, key, { email, beside, cards });
      if (answer.status === 404) return "Name in `beside` one of the person's delegated cards: the new ones take its team and project.";
      if (answer.status === 422) return (await answer.json()).error;
      if (!answer.ok) throw new Error(`Vera Code answered ${answer.status}`);
      return null;
    },
    async card(email, beside, name, { title, body: description, estimate, kind, area }) {
      const answer = await post(`${url}/head/plan-card`, key, { email, beside, key: name, title, description, estimate, kind, area });
      const body = await answer.json().catch(() => ({}));
      if (answer.ok && body.identifier) return body.identifier;
      // What the tracker refuses for good, or a card that is delegated no more, is not tried again by itself.
      throw Object.assign(new Error(body.error ?? `Vera Code answered ${answer.status}`), { permanent: answer.status === 404 || answer.status === 422, beside: answer.status === 404 });
    },
  };
}
