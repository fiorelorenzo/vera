// What the planning service asks of the services it works with, all on this machine: the head, to run the turn a
// plan goes on with; Vera Code's service, the one holder of the trackers' tokens, to file the cards of a plan; and the
// code reader, for the findings of a research of the project's code.
import { IDENTITY_HEADER } from "../../secrets/identity.mjs";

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

/**
 * The code reader's `GET /v1/research/<id>`: the findings of a `repo_research` report, to the person and project it was made for,
 * or null when it is not kept (any more). No key of the reader is held here: the head's signed identity of the call, forwarded as
 * it came, is what names whose report may be read.
 */
export function codeReports({ url }) {
  return async (id, identity) => {
    const answer = await fetch(`${url}/v1/research/${encodeURIComponent(id)}`, { headers: { [IDENTITY_HEADER]: identity }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (answer.status === 404) return null;
    if (!answer.ok) throw new Error(`the code reader answered ${answer.status}`);
    return (await answer.json()).findings;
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
