// The two questions the agent sync asks of the head's `librechat.yaml` before it writes anything: is the endpoint-level
// tool approval on, and does the file it is about to write still parse with a non-empty model picker. They used to be
// asked by running the head's own `js-yaml` through `docker compose exec`, which a Settings apply reaches only through
// its Docker guard, where the exec's stdin stream ended early ("unexpected EOF") and every sync from Settings failed.
// The `yaml` package reads YAML 1.2 as `js-yaml` does for these keys (only `true` is true), so the answer is the same.
import { parse } from "yaml";

/**
 * Whether `endpoints.agents.toolApproval.enabled` is exactly `true`.
 * @param {string} text the head's config file
 * @returns {boolean}
 */
export function toolApprovalEnabled(text) {
  return parse(text)?.endpoints?.agents?.toolApproval?.enabled === true;
}

/**
 * How many model specs the file offers; throws when it does not parse or offers none, since the head serves a config it
 * cannot parse as an empty one and the picker would be empty.
 * @param {string} text the config file about to be written
 * @returns {number}
 */
export function modelSpecCount(text) {
  const count = (parse(text)?.modelSpecs?.list ?? []).length;
  if (count < 1) throw new Error("parsed, but modelSpecs.list is empty");
  return count;
}
