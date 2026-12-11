// LOR-813, LOR-1162: what a coding agent is given of GitHub, and how its `git` and `gh` reach it.
//
// An agent on a repository the GitHub App covers is given an ADDRESS and a KEY, never a token that can write: `ASSISTANT_RUN_CHANNEL` (its own channel on the dispatch service, `/worker/<id>`),
// `ASSISTANT_RUN_KEY` (a key that opens that one run's routes: `packages/dispatch-mcp/run-key.mjs`) and `ASSISTANT_GITHUB_HOST`. Its git is told to send the repository's own address to the channel
// (`GIT_CONFIG_*`: `url.<channel>/git/<owner>/<repo>.git.insteadOf`), where `packages/dispatch-mcp/git-bridge.mjs` forwards a fetch and a push with the run's installation token after checking that a push
// names the run's own branch and nothing else; the credential helper of the worker image (`deploy/install/git-credential-assistant-github`) answers git's question for the channel with the run's key and for
// GitHub with nothing, and the `gh` wrapper (`deploy/install/gh`) asks `GET $ASSISTANT_RUN_CHANNEL/github-token`, which answers with a READ-ONLY token narrowed to the run's one repository.
//
// None of these is an app secret, a user token or a token that can write. Names only are given to a container (`docker run -e NAME`); the values are in the supervisor's environment and in no file.

/**
 * The variables a run is given: its channel and its key (every run that is not a research run, LOR-1152: they are what `vera-lease` leases a key through), and, only when dispatch found its repository
 * covered by the App, the GitHub host and what points its git at the channel. @param {{ channel: string, key: string, host?: string, repo?: string }} run `repo` is `owner/name`
 */
export function runGithubEnv({ channel, key, host, repo }) {
  const env = { ASSISTANT_RUN_CHANNEL: channel, ASSISTANT_RUN_KEY: key, ...(host ? { ASSISTANT_GITHUB_HOST: host } : {}) };
  if (!host || !repo) return env;
  // The repository's address as a remote records it, with and without `.git`: both go to the channel's one address for it.
  const through = `url.${channel}/git/${repo}.git.insteadOf`;
  const addresses = [`https://${host}/${repo}.git`, `https://${host}/${repo}`];
  addresses.forEach((address, at) => Object.assign(env, { [`GIT_CONFIG_KEY_${at}`]: through, [`GIT_CONFIG_VALUE_${at}`]: address }));
  return { ...env, GIT_CONFIG_COUNT: String(addresses.length) };
}
