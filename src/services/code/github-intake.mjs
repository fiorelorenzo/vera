// How a delegated issue reaches Vera Code (docs/servers/code.md, "Issues of GitHub"): the webhook of the installation's GitHub App, in the events
// `linear-intake.mjs` handles. The label `vera` delegates, taking it off takes the work back, and a closed or transferred issue ends it. The title and
// body a run reads are the ones of the delegation: whoever may not delegate and edits them stops the run.
import { createHmac, timingSafeEqual } from "node:crypto";
import { LABEL, cardIdOf, identifierOf } from "./github-issues.mjs";

export const GITHUB_WEBHOOK_PATH = "/hooks/github";

/** Whether `header` (`sha256=<hex>`) is the signature of `raw` under `secret`. */
export function signsGitHub(secret, raw, header) {
  const given = Buffer.from(String(header ?? "").replace(/^sha256=/, ""), "hex");
  const expected = createHmac("sha256", secret).update(raw).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** What the service has to do about a payload, or null for one that asks nothing of it. */
export function githubEventOf(name, body) {
  const { action, issue, repository, sender, label, changes } = body;
  // A bot's label starts nothing: the App's own writes come back here too.
  if (name !== "issues" || !issue || !repository) return null;
  const cardId = cardIdOf(repository.full_name, issue.number);
  const about = { cardId, identifier: identifierOf(repository.full_name, issue.number), team: repository.full_name };
  const words = { title: issue.title, description: issue.body ?? "" };
  if (action === "labeled" && label?.name === LABEL && sender?.type !== "Bot") return { type: "assigned", email: sender.login, words, ...about };
  const labels = issue.labels?.map(({ name }) => name);
  if (action === "edited" && (changes?.title || changes?.body)) return { type: "edited", email: sender?.login, words, labels: labels ?? [], ...about };
  if (action === "transferred") return { type: "gone", ...about };
  if (action === "unlabeled" && label?.name === LABEL) return { type: "unassigned", ...about };
  if (action === "closed") return { type: "status", ...about };
  // What may make an issue a ready card, or stop it being one (`ready.mjs`).
  if (["labeled", "unlabeled", "assigned", "unassigned", "reopened"].includes(action) && sender?.type !== "Bot") {
    return { type: "changed", cardId, ...(labels ? { fresh: { labels: labels.map((name) => ({ name, group: null })), closed: issue.state === "closed" } } : {}) };
  }
  return null;
}
