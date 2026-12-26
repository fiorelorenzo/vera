// What the two ends of a project's check agree on (`repo_check`, docs/develop/servers/code-reader.md, "Running a check"): the code reader, which
// makes the archive of one commit and asks for the run, and the workspace service, which runs it in its sandbox.

export const CHECK = Object.freeze({
  commandChars: 4000,
  /** The tree a check copies: past either, it is refused. */
  files: 50_000,
  bytes: 256 * 1024 ** 2,
  /** The longest a check may take, whatever `workspace.jobs.timeoutSeconds` allows: the head gives the reader's calls ten minutes. */
  maxSeconds: 540,
});

/** The largest tar those limits make: the files, their headers (a long name takes a second one) and padding. */
export const CHECK_TAR_BYTES = CHECK.bytes + CHECK.files * 2560 + 1024;

/** The key of `POST /v1/check`, under the tenant's credential root (`secrets/service-key.mjs`): the code reader and the workspace service alone hold it, and it opens nothing else. */
export const CHECK_KEY_FILE = "code-check.key";
