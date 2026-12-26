// Where the newest release of a pinned tool is found and how its checksum or digest is computed. A tool's `source` says where the version comes from, `hashes` names the files whose
// sha256 the pin records, `image` the registry image whose manifest digest it records; every number this returns is read from the origin or computed from its bytes here, never
// copied from a release note.
//
//   source.kind   what it reads                                                            gives
//   github-release  a repository's releases (never a draft or a prerelease)                version
//   github-tag      a repository's tags                                                    version, commit, commit7
//   npm             a package's registry document                                          version, integrity
//   url-listing     a page, every match of `pattern` (one capture group: the version)      version
//   json            a JSON document, the dotted path `path`                                 version
//   dockerhub-tags  a Docker Hub repository's tags that match `versionPattern`              version
//   floating-tag    nothing: the tag of `image` is the moving thing, its digest is the pin    (digest only)
//
// `versionPattern` holds a tool to a line of versions (a regular expression source tested on the version). `image` is `{ ref, tag }` and adds `digest`, the digest of the
// manifest list a tag names, which is what `docker pull <ref>@<digest>` verifies. `hashes` is `{ <name>: { url } }` and adds `<name>`, the sha256 of that download. Templates
// may use {version}, {tag} (the release tag: the source's `tagPrefix` and the version) and what else the source gives (a tag's {commit}). A tool whose release publishes a signed list of its checksums names it in
// `checksums`; each of `hashes` is then `{ asset }`, a name of that list, read only after the list's signature verified as the `signer`'s.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newest } from "./versions.mjs";

/** A release or an asset that is named but not there yet (a tag whose image is still being built): the tool is skipped this week, which is not a failure. */
export class NotPublished extends Error {}

const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/** `ghcr.io/owner/name` -> host and repository; a name with no registry is Docker Hub's, and a bare one is in its `library/`. */
export function parseImageRef(ref) {
  const parts = ref.split("/");
  let host = "docker.io";
  if (parts.length > 1 && (parts[0].includes(".") || parts[0].includes(":") || parts[0] === "localhost")) host = parts.shift();
  let repo = parts.join("/");
  if (host === "docker.io" && !repo.includes("/")) repo = `library/${repo}`;
  return { host, repo };
}

export const fill = (template, vars) =>
  template.replace(/\{(\w+)\}/g, (_, key) => {
    if (!(key in vars)) throw new Error(`the template ${template} names {${key}}, which this source does not give`);
    return String(vars[key]);
  });

function openssl(args) {
  const r = spawnSync("openssl", args, { encoding: "utf8" });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`openssl ${args[0]}: ${(r.stderr || r.stdout).trim().slice(-300)}`);
  return r.stdout;
}

/**
 * Throws unless `signature` (a detached CMS signature in DER) is a valid signature of `content` by a code-signing certificate whose subject is `signer` (RFC 2253) and whose
 * chain ends in an authority of this machine (or of `caFile`, for a test).
 */
export function verifySignature({ content, signature, signer, caFile }) {
  const dir = mkdtempSync(join(tmpdir(), "pin-signature-"));
  try {
    const file = (name) => join(dir, name);
    writeFileSync(file("content"), content);
    writeFileSync(file("signature"), signature);
    // `-purpose any`: the certificate is a code-signing one, which the default (e-mail) purpose refuses; that it is one is checked below.
    openssl(["cms", "-verify", "-binary", "-inform", "DER", "-in", file("signature"), "-content", file("content"), "-purpose", "any", ...(caFile ? ["-CAfile", caFile] : []), "-signer", file("signer"), "-out", "/dev/null"]);
    const certificate = openssl(["x509", "-in", file("signer"), "-noout", "-subject", "-nameopt", "RFC2253", "-ext", "extendedKeyUsage"]);
    const subject = /^subject=(.*)$/m.exec(certificate)?.[1];
    if (subject !== signer) throw new Error(`signed by ${JSON.stringify(subject)}, not by ${JSON.stringify(signer)}`);
    if (!/Code Signing/.test(certificate)) throw new Error("the signer's certificate is not a code-signing one");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function createResolver({ fetch = globalThis.fetch, token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN, caFile } = {}) {
  async function get(url, headers = {}) {
    const res = await fetch(url, { headers: { "user-agent": "vera-pin-bumps", ...headers }, redirect: "follow" });
    if (!res.ok) throw Object.assign(new Error(`${url} answers ${res.status}`), { status: res.status });
    return res;
  }
  const json = async (url, headers) => (await get(url, headers)).json();
  const github = (path) => json(`https://api.github.com${path}`, { accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}) });

  async function sha256Of(url) {
    const hash = createHash("sha256");
    let res;
    try {
      res = await get(url);
    } catch (e) {
      throw e.status === 404 ? new NotPublished(`${url} is not published (404)`) : e;
    }
    for await (const chunk of res.body) hash.update(chunk);
    return hash.digest("hex");
  }

  async function bytesOf(url) {
    try {
      return Buffer.from(await (await get(url)).arrayBuffer());
    } catch (e) {
      throw e.status === 404 ? new NotPublished(`${url} is not published (404)`) : e;
    }
  }

  /** The release's checksum list as name -> sha256, once its signature verified. */
  async function signedChecksums({ url, signature, signer }, vars) {
    const listUrl = fill(url, vars);
    const content = await bytesOf(listUrl);
    verifySignature({ content, signature: await bytesOf(fill(signature, vars)), signer, caFile });
    const sums = new Map([...content.toString("utf8").matchAll(/^([0-9a-f]{64}) [ *](\S+)$/gm)].map((m) => [m[2], m[1]]));
    return { listUrl, sums };
  }

  async function manifestDigest(ref, tag) {
    const { host, repo } = parseImageRef(ref);
    const base = host === "docker.io" ? "https://registry-1.docker.io" : `https://${host}`;
    const url = `${base}/v2/${repo}/manifests/${tag}`;
    const ask = (headers) => fetch(url, { method: "HEAD", headers: { "user-agent": "vera-pin-bumps", accept: MANIFEST_TYPES, ...headers } });
    let res = await ask({});
    if (res.status === 401) {
      const challenge = Object.fromEntries([...(res.headers.get("www-authenticate") ?? "").matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
      if (!challenge.realm) throw new Error(`${url} wants a login this resolver does not know`);
      const auth = new URL(challenge.realm);
      if (challenge.service) auth.searchParams.set("service", challenge.service);
      auth.searchParams.set("scope", challenge.scope ?? `repository:${repo}:pull`);
      const body = await json(auth);
      res = await ask({ authorization: `Bearer ${body.token ?? body.access_token}` });
    }
    if (res.status === 404) throw new NotPublished(`${ref}:${tag} is not in the registry`);
    if (!res.ok) throw new Error(`${url} answers ${res.status}`);
    const digest = res.headers.get("docker-content-digest");
    if (!/^sha256:[0-9a-f]{64}$/.test(digest ?? "")) throw new Error(`${url} gave no sha256 digest`);
    return digest.slice("sha256:".length);
  }

  const kinds = {
    async "github-release"(src) {
      const prefix = src.tagPrefix ?? "";
      const releases = await github(`/repos/${src.repo}/releases?per_page=100`);
      const version = newest(
        releases.filter((r) => !r.draft && !r.prerelease && r.tag_name.startsWith(prefix)).map((r) => r.tag_name.slice(prefix.length)),
        src.versionPattern,
      );
      if (!version) throw new Error(`no release of ${src.repo} is a candidate`);
      return { version, tag: prefix + version, extra: {} };
    },
    async "github-tag"(src) {
      const prefix = src.tagPrefix ?? "";
      const commits = new Map();
      for (let page = 1; page <= 10; page++) {
        const tags = await github(`/repos/${src.repo}/tags?per_page=100&page=${page}`);
        for (const t of tags) if (t.name.startsWith(prefix)) commits.set(t.name.slice(prefix.length), t.commit.sha);
        if (tags.length < 100) break;
      }
      const version = newest([...commits.keys()], src.versionPattern);
      if (!version) throw new Error(`no tag of ${src.repo} is a candidate`);
      const commit = commits.get(version);
      return { version, tag: prefix + version, extra: { commit, commit7: commit.slice(0, 7) } };
    },
    async npm(src) {
      const doc = await json(`https://registry.npmjs.org/${src.package.replace("/", "%2F")}`, { accept: "application/vnd.npm.install-v1+json" });
      const version = newest(Object.keys(doc.versions), src.versionPattern);
      if (!version) throw new Error(`no version of ${src.package} is a candidate`);
      return { version, tag: version, extra: { integrity: doc.versions[version].dist.integrity } };
    },
    async "url-listing"(src) {
      const text = await (await get(src.url)).text();
      const version = newest([...text.matchAll(new RegExp(src.pattern, "g"))].map((m) => m[1]), src.versionPattern);
      if (!version) throw new Error(`${src.url} lists no version that matches ${src.pattern}`);
      return { version, tag: version, extra: {} };
    },
    async json(src) {
      const version = String(src.path.split(".").reduce((node, key) => node?.[key], await json(src.url)) ?? "");
      if (!version) throw new Error(`${src.url} has nothing at ${src.path}`);
      return { version, tag: version, extra: {} };
    },
    async "dockerhub-tags"(src) {
      const { repo } = parseImageRef(src.repository);
      const names = [];
      let url = `https://hub.docker.com/v2/repositories/${repo}/tags?page_size=100&ordering=last_updated&name=${encodeURIComponent(src.name)}`;
      for (let page = 0; url && page < 5; page++) {
        const body = await json(url);
        names.push(...body.results.map((r) => r.name));
        url = body.next;
      }
      const version = newest(names, src.versionPattern);
      if (!version) throw new Error(`no tag of ${src.repository} is a candidate`);
      return { version, tag: version, extra: {} };
    },
    async "floating-tag"() {
      return { version: null, tag: null, extra: {} };
    },
  };

  /** The newest release of a tool as `{ version, label, values, evidence }`; `version` is null for a floating tag, and `label` is what a title says (a version, or the start of a digest). */
  return async function resolve(tool) {
    const kind = kinds[tool.source.kind];
    if (!kind) throw new Error(`${tool.id}: no source kind ${tool.source.kind}`);
    const found = await kind(tool.source);
    const vars = { version: found.version, tag: found.tag, ...found.extra };
    const values = { ...(found.version ? { version: found.version } : {}), ...found.extra };
    const evidence = [];
    if (found.version) evidence.push(`version ${found.version}: newest release of ${describe(tool.source)}`);
    if (tool.image) {
      const ref = tool.image.ref;
      const tag = fill(tool.image.tag, vars);
      values.digest = await manifestDigest(ref, tag);
      evidence.push(`digest: manifest digest of ${ref}:${tag} as the registry serves it`);
    }
    if (tool.checksums) {
      const { listUrl, sums } = await signedChecksums(tool.checksums, vars);
      for (const [name, spec] of Object.entries(tool.hashes ?? {})) {
        const asset = fill(spec.asset, vars);
        if (!sums.has(asset)) throw new NotPublished(`${listUrl} does not list ${asset}`);
        values[name] = sums.get(asset);
        evidence.push(`${name}: the sha256 ${listUrl} lists for ${asset}; the list's signature verified as ${tool.checksums.signer}`);
      }
    }
    for (const [name, spec] of tool.checksums ? [] : Object.entries(tool.hashes ?? {})) {
      const url = fill(spec.url, vars);
      values[name] = await sha256Of(url);
      evidence.push(`${name}: sha256 of ${url}, computed from the download`);
    }
    return { version: found.version, label: found.version ?? `sha256:${values.digest.slice(0, 12)}`, values, evidence };
  };
}

function describe(src) {
  return src.repo ?? src.package ?? src.repository ?? src.url;
}
