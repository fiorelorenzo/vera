// LOR-794: which repository addresses an installation clones, and what each one is called on disk.
//
// A repository is added from Settings by its address. The address is the one place a token could be sent to a host the writer chose, so it
// is judged here, once, by the schema (`dispatch.repos`), by the Settings service when it builds the change and by dispatch when it clones
// and when it starts a run (`coveredRepo`): an `https` address of a GitHub repository
// (`github.com`) or of the one host the operator configured (`dispatch.repoHost`, a GitHub Enterprise server), `<host>/<owner>/<repo>`
// and nothing more. No other scheme, no user name or password in it, no port, query or fragment, no further path.

/** The host an installation may always clone from. */
export const GITHUB_HOST = "github.com";

/** A host name as `dispatch.repoHost` writes it: lower-case labels, dots and hyphens, no port. */
export const REPO_HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

/** The hosts an address may name: GitHub, and the configured one when there is one. */
export const allowedRepoHosts = (configured) => (configured && configured !== GITHUB_HOST ? [GITHUB_HOST, configured] : [GITHUB_HOST]);

/**
 * @param {unknown} text the address as typed
 * @param {{ host?: string }} [options] `host` is the tenant's `dispatch.repoHost`
 * @returns {{ ok: true, host: string, owner: string, repo: string, name: string, url: string } | { ok: false, reason: string }}
 *   `name` is the folder the clone gets under the repository folder (the repository's own name); `url` is the address in its one canonical form.
 */
export function parseRepoUrl(text, { host: configured } = {}) {
  const hosts = allowedRepoHosts(configured);
  const where = hosts.length === 1 ? hosts[0] : `${hosts[0]} or ${hosts[1]}`;
  const fail = (reason) => ({ ok: false, reason });
  if (typeof text !== "string" || text.trim() === "") return fail(`write the repository's address, for example https://${hosts[0]}/owner/repository`);
  const raw = text.trim();
  if (/[\s\0-\x1f\x7f]/.test(raw)) return fail("an address has no spaces or control characters in it");
  let url;
  try {
    url = new URL(raw);
  } catch {
    return fail(`that is not an address: write it like https://${hosts[0]}/owner/repository`);
  }
  if (url.protocol !== "https:") return fail(`only https addresses are cloned (https://${hosts[0]}/owner/repository), not ${url.protocol.replace(/:$/, "")}`);
  if (url.username !== "" || url.password !== "") return fail("an address has no user name or password in it");
  if (url.port !== "") return fail("an address has no port in it");
  if (url.search !== "" || url.hash !== "") return fail("an address has no query or fragment in it");
  if (!hosts.includes(url.hostname)) return fail(`only repositories on ${where} are cloned, not ${url.hostname}`);
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 2) return fail(`write the address of the repository itself, https://${url.hostname}/owner/repository, not a page inside it`);
  const [owner, rest] = parts;
  const repo = rest.replace(/\.git$/, "");
  if (!OWNER.test(owner)) return fail(`"${owner}" is not an owner name`);
  if (!REPO.test(repo) || repo === "." || repo === "..") return fail(`"${rest}" is not a repository name`);
  return { ok: true, host: url.hostname, owner, repo, name: repo, url: `https://${url.hostname}/${owner}/${repo}` };
}

/**
 * LOR-813: which repository of `dispatch.repos` a checkout is, judged by what the checkout itself says (its remotes), never by its folder's name: the entry whose address is
 * one of `remoteUrls`, with the host, owner and name the GitHub App is asked about. A run gets a token for such a repository and for no other: a checkout that only carries a
 * listed repository's name but points elsewhere, an `ssh` or local remote, or a repository that is not in the list is not covered.
 *
 * @param {{ repos?: { url: string }[], repoHost?: string }} dispatch the tenant's `dispatch` block
 * @param {string[]} remoteUrls the URLs of the checkout's remotes
 * @returns {{ host: string, owner: string, repo: string, name: string, url: string, entry: { url: string } } | null}
 */
export function coveredRepo(dispatch, remoteUrls) {
  const same = (a, b) => a.host === b.host && a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
  const remotes = [];
  for (const url of remoteUrls ?? []) {
    const parsed = parseRepoUrl(String(url).replace(/\/+$/, ""), { host: dispatch?.repoHost });
    if (parsed.ok) remotes.push(parsed);
  }
  for (const entry of dispatch?.repos ?? []) {
    const listed = parseRepoUrl(entry.url, { host: dispatch.repoHost });
    if (listed.ok && remotes.some((remote) => same(remote, listed))) return { ...listed, entry };
  }
  return null;
}
