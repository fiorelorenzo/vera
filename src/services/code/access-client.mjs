// How the code reader asks for the repositories of a chat's project and for a read token on one of them: two calls to the Settings
// service, which alone holds the App's key and the people's GitHub sign-ins (docs/develop/servers/code-access.md). The caller presents the
// reader's own key and forwards the head's signed identity of audience `code-read`, so who and where are never an argument of a model.

const TIMEOUT_MS = 30_000;

/** `code` is `not_found` (nothing there for this person), `paused` (with `reason`) or `unavailable`. */
export class CodeAccessError extends Error {
  constructor(code, message, reason) {
    super(message);
    this.name = "CodeAccessError";
    this.code = code;
    if (reason) this.reason = reason;
  }
}

/**
 * @param {object} args
 * @param {string} args.url - the Settings service, `http://127.0.0.1:<settings.port>`.
 * @param {() => string} args.key - the credential `CODE_READER_API_KEY`, read on every call.
 * @param {typeof fetch} [args.fetch]
 */
export function createCodeAccessClient({ url, key, fetch: send = fetch }) {
  async function call(method, path, identity, body) {
    let res;
    let data;
    try {
      res = await send(`${url.replace(/\/+$/, "")}${path}`, {
        method,
        headers: { authorization: `Bearer ${key()}`, "x-vera-identity": identity, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      data = await res.json();
    } catch (error) {
      throw new CodeAccessError("unavailable", `the repositories could not be reached: ${error.message}`);
    }
    if (res.ok) return data;
    const code = res.status === 404 ? "not_found" : data.code === "paused" ? "paused" : "unavailable";
    throw new CodeAccessError(code, data.message ?? "the repositories could not be reached", data.reason);
  }

  return {
    /** `[{ id, repositoryId, fullName, private, branch, folder, state, reason }]` of the project, each checked now. */
    repositories: async ({ project, identity }) => (await call("GET", `/v1/repositories?project=${encodeURIComponent(project)}`, identity)).repositories,
    /** `{ token, expiresAt, fullName, repositoryId, branch, folder }`; `repository` is the link's own id. */
    tokenFor: ({ project, repository, identity }) => call("POST", `/v1/repositories/${encodeURIComponent(repository)}/token`, identity, { project }),
  };
}
