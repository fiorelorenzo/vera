// The part of an OCI registry the update reads, over the registry's own HTTP API: which releases exist (`tags/list` of the manifest image) and what
// one names (its manifest, its config's labels, `release.mjs`). It needs no Docker daemon, so the Settings service can look for a newer release by itself, with
// the pull token of the install (`read:packages` on GHCR) and nothing else. It speaks the registry token dance (a 401 that names a realm, a token fetched with
// the same login) and plain Basic, and it speaks plain HTTP only to a loopback registry (the proof's) or when told to.
import { releaseFromLabels, RELEASE_REPO, newestVersion, isVersion } from "./release.mjs";

const MANIFEST_TYPES = ["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json", "application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"].join(", ");
const MAX_PAGES = 20;

export class RegistryError extends Error {
  constructor(message, { status = null, code = "registry" } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** `ghcr.io/owner` -> `{ host: "ghcr.io", path: "owner" }`; `127.0.0.1:5000` -> `{ host, path: "" }`. */
export function parseRegistry(prefix) {
  const text = String(prefix ?? "").trim().replace(/\/+$/, "");
  if (!text || /\s|^https?:\/\//.test(text)) throw new RegistryError(`"${prefix}" is not a registry prefix (a host, then an optional path: ghcr.io/<owner>)`, { code: "invalid" });
  const slash = text.indexOf("/");
  return { host: slash < 0 ? text : text.slice(0, slash), path: slash < 0 ? "" : text.slice(slash + 1) };
}

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(:\d+)?$/;

/** `Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:o/r:pull"` -> `{ scheme, realm, service, scope }`. */
export function parseChallenge(header) {
  if (!header) return null;
  const m = /^(\w+)\s*(.*)$/.exec(header.trim());
  if (!m) return null;
  const params = {};
  for (const p of m[2].matchAll(/(\w+)="([^"]*)"/g)) params[p[1]] = p[2];
  return { scheme: m[1].toLowerCase(), ...params };
}

/**
 * @param {{ registry: string, user?: string, token?: string, login?: () => Promise<{ user: string, token: string } | null>, fetch?: typeof fetch, insecure?: boolean }} options
 *   `login` is asked at the first request that needs one, instead of a `user` and `token` given now.
 */
export function createRegistry({ registry, user, token, login = async () => (user && token ? { user, token } : null), fetch: fetchImpl = fetch, insecure = false }) {
  const { host, path } = parseRegistry(registry);
  const scheme = insecure || LOOPBACK.test(host) ? "http" : "https";
  let asked;
  const basicHeader = () => (asked ??= login().then((got) => (got ? `Basic ${Buffer.from(`${got.user}:${got.token}`).toString("base64")}` : null)));
  /** Bearer tokens by the challenge that asked for them. */
  const tokens = new Map();
  const repoPath = (name) => (path ? `${path}/${name}` : name);
  const timeout = () => AbortSignal.timeout(20_000);

  async function bearerFor(challenge) {
    const key = `${challenge.realm}|${challenge.service ?? ""}|${challenge.scope ?? ""}`;
    if (tokens.has(key)) return tokens.get(key);
    const url = new URL(challenge.realm);
    if (challenge.service) url.searchParams.set("service", challenge.service);
    if (challenge.scope) url.searchParams.set("scope", challenge.scope);
    const basic = await basicHeader();
    const res = await fetchImpl(url, { headers: basic ? { authorization: basic } : {}, signal: timeout() });
    if (res.status === 401 || res.status === 403) throw new RegistryError(`the registry refused the login${basic ? "" : " (none is set: a private registry needs a user and a token that may read packages)"}`, { status: res.status, code: "login" });
    if (!res.ok) throw new RegistryError(`the registry's token service answered ${res.status}`, { status: res.status });
    const body = await res.json();
    const value = body.token ?? body.access_token;
    if (!value) throw new RegistryError("the registry's token service gave no token");
    tokens.set(key, value);
    return value;
  }

  /** GET with the registry's authentication; returns the response (a non-2xx is the caller's to read). */
  async function get(url, accept) {
    const headers = accept ? { accept } : {};
    let res = await fetchImpl(url, { headers, signal: timeout() });
    if (res.status !== 401) return res;
    const challenge = parseChallenge(res.headers.get("www-authenticate"));
    if (!challenge) return res;
    await res.arrayBuffer().catch(() => {});
    if (challenge.scheme === "basic") {
      const basic = await basicHeader();
      if (!basic) throw new RegistryError("the registry wants a login and none is set (a private registry needs a user and a token that may read packages)", { status: 401, code: "login" });
      return fetchImpl(url, { headers: { ...headers, authorization: basic }, signal: timeout() });
    }
    if (challenge.scheme !== "bearer" || !challenge.realm) return res;
    const bearer = await bearerFor(challenge);
    res = await fetchImpl(url, { headers: { ...headers, authorization: `Bearer ${bearer}` }, signal: timeout() });
    return res;
  }

  const api = (name, rest) => `${scheme}://${host}/v2/${repoPath(name)}/${rest}`;

  async function checked(res, what) {
    if (res.ok) return res;
    if (res.status === 401 || res.status === 403) throw new RegistryError(`the registry refused to ${what} (${res.status}): the login is wrong or may not read packages`, { status: res.status, code: "login" });
    if (res.status === 404) throw new RegistryError(`${what}: not found in the registry`, { status: 404, code: "missing" });
    throw new RegistryError(`the registry answered ${res.status} to ${what}`, { status: res.status });
  }

  /** Every tag of `name` (one repository under the prefix). */
  async function tags(name) {
    const all = [];
    let url = api(name, "tags/list?n=200");
    for (let page = 0; page < MAX_PAGES && url; page++) {
      const res = await checked(await get(url), `list the tags of ${name}`);
      const body = await res.json();
      all.push(...(body.tags ?? []));
      const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1];
      url = next ? new URL(next, `${scheme}://${host}`).href : null;
    }
    return all;
  }

  /** The labels of the image `name:ref` and the digest of its manifest, from the registry alone. */
  async function labelsOf(name, ref) {
    let res = await checked(await get(api(name, `manifests/${ref}`), MANIFEST_TYPES), `read ${name}:${ref}`);
    let digest = res.headers.get("docker-content-digest");
    let manifest = await res.json();
    // A multi-platform image is an index: the labels are the same for every platform, so the first real one is read.
    if (Array.isArray(manifest.manifests)) {
      const entry = manifest.manifests.find((m) => m.platform && m.platform.architecture !== "unknown") ?? manifest.manifests[0];
      if (!entry) throw new RegistryError(`${name}:${ref} is an empty index`);
      res = await checked(await get(api(name, `manifests/${entry.digest}`), MANIFEST_TYPES), `read ${name}@${entry.digest}`);
      manifest = await res.json();
    }
    const configDigest = manifest.config?.digest;
    if (!configDigest) throw new RegistryError(`${name}:${ref} has no config`);
    const config = await (await checked(await get(api(name, `blobs/${configDigest}`)), `read the config of ${name}:${ref}`)).json();
    return { labels: config.config?.Labels ?? config.container_config?.Labels ?? {}, digest };
  }

  return {
    host,
    path,
    /** The release published as `vera-release:<version>`, and the digest of its manifest image. */
    async release(version) {
      if (!isVersion(version)) throw new RegistryError(`"${version}" is not a release version`, { code: "invalid" });
      const { labels, digest } = await labelsOf(RELEASE_REPO, version).catch((err) => {
        if (err.code === "missing") throw new RegistryError(`there is no release ${version} in ${host}${path ? `/${path}` : ""}`, { status: 404, code: "missing" });
        throw err;
      });
      const release = releaseFromLabels(labels);
      if (release.version !== version) throw new RegistryError(`the image tagged ${version} says it is release ${release.version}`, { code: "mismatch" });
      return { release, digest };
    },
    /** Every release version published. */
    async versions() {
      return (await tags(RELEASE_REPO)).filter(isVersion);
    },
    /** The newest published release, or null when there is none. */
    async newest() {
      const version = newestVersion(await tags(RELEASE_REPO));
      return version ? this.release(version) : null;
    },
    tags,
    labelsOf,
  };
}
