// Whether a GitHub token can do what a delivery does with it, asked before it is saved (Settings, Code) and again when the area is looked at.
import { GITHUB_URL } from "./github.mjs";

const TIMEOUT_MS = 10_000;
/** No commit has this id, so the request below is judged for its permission and creates nothing. */
const NO_COMMIT = "0".repeat(40);

/**
 * `null` when the token reads `repo` and may write its contents, else why not: `token_refused`, `token_no_repo`, `token_no_write` or
 * `unreachable`. GitHub answers a fine-grained token's read of a repository with the *person's* permissions, so writing is told by asking
 * for a branch at a commit that does not exist: 422 where the token may write, 403 or 404 where it may not.
 */
export async function tokenProblem(token, repo, { fetch: send = fetch, url = GITHUB_URL } = {}) {
  const call = (method, path, body) =>
    send(`${url}${path}`, {
      method,
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  try {
    const read = await call("GET", `/repos/${repo}`);
    if (read.status === 401) return "token_refused";
    if (read.status === 403 || read.status === 404) return "token_no_repo";
    if (!read.ok) return "unreachable";
    const write = await call("POST", `/repos/${repo}/git/refs`, { ref: "refs/heads/vera-permission-check", sha: NO_COMMIT });
    if (write.status === 422) return null;
    return write.status === 401 || write.status === 403 || write.status === 404 ? "token_no_write" : "unreachable";
  } catch {
    return "unreachable";
  }
}
