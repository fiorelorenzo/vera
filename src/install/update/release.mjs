// What a release is. A release is a set of image references, each pinned by digest, under a version:
//
//   head      the head's base image (`<registry>/librechat@sha256:...`), which the install stamps its tenant's brand onto
//   services  the image every service of the install runs from (`<registry>/vera-services@sha256:...`)
//   worker    the image of the coding agents, named only by releases made while they existed (`<registry>/vera-worker@sha256:...`): a manifest that has it still parses, and a release made now has none
//   browser   the browser's image (`<registry>/vera-browser@sha256:...`), when the install has a browser
//   sandbox, sandbox-chrome   the image sandbox runs execute in (`<registry>/vera-sandbox@sha256:...`) and its variant with headless Chrome (`vera-sandbox-chrome`)
//   desktop   the image of the throwaway desktops (`features.desktop`, experimental; `vera-desktop`), pulled only where they are on
//   runner, runner-chrome   the image a Vera Code run executes in on a paired machine (`vera-runner`, docs/develop/servers/run-container.md) and its variant with Chromium
//
// It is published as one more image, `<registry>/vera-release:<version>`, built from nothing (`FROM scratch`) and carrying the set as labels. A label
// set is what a shell script can read with `docker image inspect` and what a registry client reads from the image's config, so the same manifest is read
// by `install.sh`, by `veractl update` and by the Settings service without any of them parsing anything but a string. Nothing here touches Docker or the
// network: the pure parts of the update, tested on their own.

/** The repository of the manifest image, under the registry prefix. */
export const RELEASE_REPO = "vera-release";

/** The label namespace of the manifest image. */
export const LABEL = "com.vera.release";

/** What each image is called in the registry, under the prefix. The head's base keeps the name the fork's own publisher gives it (`deploy/fork/base-image.mjs`). */
export const IMAGE_REPOS = Object.freeze({ head: "librechat", services: "vera-services", worker: "vera-worker", browser: "vera-browser", sandbox: "vera-sandbox", "sandbox-chrome": "vera-sandbox-chrome", desktop: "vera-desktop", runner: "vera-runner", "runner-chrome": "vera-runner-chrome" });

/** The kinds a release names. The browser, sandbox and runner images are the ones an install may not have (a release made before they existed names none). */
export const KINDS = Object.freeze(["head", "services", "worker", "browser", "sandbox", "sandbox-chrome", "desktop", "runner", "runner-chrome"]);

/** The kinds a release may leave out. */
export const OPTIONAL_KINDS = Object.freeze(["worker", "browser", "sandbox", "sandbox-chrome", "desktop", "runner", "runner-chrome"]);

/**
 * Whether an update pulls a release's image of `kind` on the installation's own machine; both of its processes ask. The run images are the paired
 * machines' to pull, and the sandbox's Chrome variant and the desktop are large: each is pulled only where the administrator turned it on
 * (`sandbox.chrome`, `features.desktop`).
 */
export const installationPulls = (kind, { sandboxChrome = false, desktop = false } = {}) => !kind.startsWith("runner") && (kind !== "sandbox-chrome" || sandboxChrome) && (kind !== "desktop" || desktop);

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const DIGEST_REF = /^[a-z0-9][a-z0-9._:\/-]*@sha256:[0-9a-f]{64}$/;

/** Whether `text` is a release version: three numbers and an optional pre-release (`1.4.0`, `1.4.0-rc.1`). */
export const isVersion = (text) => typeof text === "string" && SEMVER.test(text);

/** @returns {{ major: number, minor: number, patch: number, pre: string[] }} */
export function parseVersion(text) {
  const m = SEMVER.exec(String(text));
  if (!m) throw new Error(`"${text}" is not a release version (1.4.0, or 1.4.0-rc.1)`);
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split(".") : [] };
}

/** Semver order: negative when `a` is older than `b`. A pre-release is older than the release it precedes. */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (const part of ["major", "minor", "patch"]) if (x[part] !== y[part]) return x[part] < y[part] ? -1 : 1;
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const l = x.pre[i];
    const r = y.pre[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    const ln = /^\d+$/.test(l);
    const rn = /^\d+$/.test(r);
    if (ln && rn && Number(l) !== Number(r)) return Number(l) < Number(r) ? -1 : 1;
    if (ln !== rn) return ln ? -1 : 1;
    if (!ln && !rn && l !== r) return l < r ? -1 : 1;
  }
  return 0;
}

/** The newest of `versions`, ignoring any that is not a release version (a registry's tag list holds other tags too). `null` when none is. */
export function newestVersion(versions) {
  const valid = versions.filter(isVersion);
  if (!valid.length) return null;
  return valid.reduce((best, v) => (compareVersions(v, best) > 0 ? v : best));
}

/** Whether `ref` is an image reference pinned by digest. A tag is not: a tag moves under a running install. */
export const isDigestRef = (ref) => typeof ref === "string" && DIGEST_REF.test(ref);

/**
 * @typedef {Object} Release
 * @property {string} version
 * @property {{ head: string, services: string, worker?: string, browser?: string, sandbox?: string, "sandbox-chrome"?: string, desktop?: string, runner?: string, "runner-chrome"?: string }} images - each `<name>@sha256:<64 hex>`
 * @property {string} [from] - the oldest release that may update straight to this one (it holds a step that removes what that release added)
 * @property {string} [created]
 */

/**
 * The release a manifest describes, or an error naming what is wrong with it. A release with a tag where a digest belongs is refused: this is the check
 * that keeps an update from running whatever a tag happens to point at on the day.
 * @param {unknown} raw
 * @returns {Release}
 */
export function validateRelease(raw) {
  const r = raw && typeof raw === "object" ? /** @type {any} */ (raw) : {};
  if (!isVersion(r.version)) throw new Error(`the release has no valid version (${JSON.stringify(r.version)})`);
  const images = r.images && typeof r.images === "object" ? r.images : {};
  for (const kind of KINDS) {
    if (images[kind] === undefined) {
      if (OPTIONAL_KINDS.includes(kind)) continue;
      throw new Error(`release ${r.version} names no ${kind} image`);
    }
    if (!isDigestRef(images[kind])) throw new Error(`release ${r.version}: the ${kind} image ${JSON.stringify(images[kind])} is not pinned by digest (<name>@sha256:<64 hex>)`);
  }
  for (const key of Object.keys(images)) if (!KINDS.includes(key)) throw new Error(`release ${r.version}: unknown image kind "${key}"`);
  if (r.from !== undefined && !isVersion(r.from)) throw new Error(`release ${r.version}: "from" is not a release version (${JSON.stringify(r.from)})`);
  if (r.from !== undefined && compareVersions(r.from, r.version) > 0) throw new Error(`release ${r.version}: "from" ${r.from} is newer than the release`);
  const release = { version: r.version, images: Object.fromEntries(KINDS.filter((k) => images[k] !== undefined).map((k) => [k, images[k]])) };
  if (r.from !== undefined) release.from = r.from;
  if (typeof r.created === "string" && r.created) release.created = r.created;
  return release;
}

/** The labels of the manifest image for `release`. @returns {Record<string, string>} */
export function releaseLabels(release) {
  const r = validateRelease(release);
  const labels = { [`${LABEL}.version`]: r.version, "org.opencontainers.image.version": r.version };
  for (const kind of KINDS) if (r.images[kind]) labels[`${LABEL}.${kind}`] = r.images[kind];
  if (r.from) labels[`${LABEL}.from`] = r.from;
  if (r.created) labels[`${LABEL}.created`] = r.created;
  return labels;
}

/** The release a manifest image's labels describe (the inverse of `releaseLabels`). @param {Record<string, string> | null | undefined} labels */
export function releaseFromLabels(labels) {
  const l = labels ?? {};
  const images = {};
  for (const kind of KINDS) if (l[`${LABEL}.${kind}`] !== undefined) images[kind] = l[`${LABEL}.${kind}`];
  return validateRelease({ version: l[`${LABEL}.version`], images, from: l[`${LABEL}.from`], created: l[`${LABEL}.created`] });
}

/**
 * The Dockerfile that builds the manifest image: nothing but its labels. A value has no `$` or newline, so it expands and splits nothing.
 * `source` (a repository URL) adds `org.opencontainers.image.source`, the label that links a GHCR package to the repository that may then read it with its own `GITHUB_TOKEN`.
 */
export function releaseDockerfile(release, { source } = {}) {
  const labels = { ...releaseLabels(release), ...(source ? { "org.opencontainers.image.source": source } : {}) };
  const lines = ["FROM scratch"];
  for (const [key, value] of Object.entries(labels)) {
    if (/[\n\r$"\\]/.test(value)) throw new Error(`label ${key} has a character a Dockerfile would read as syntax`);
    lines.push(`LABEL ${key}="${value}"`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Why `current` cannot update to `target` directly, or `null` when it can. A first-ever update (`current` null: an install made before releases
 * had versions) may go anywhere; a release never goes backwards or sideways by this route (that is `rollback`); and a release that removes what an
 * earlier one added (`from`) is not reached from before that earlier one.
 * @param {string | null} current
 * @param {Release} target
 * @param {{ allowSame?: boolean }} [options]
 */
export function updateRefusal(current, target, { allowSame = false } = {}) {
  if (current === null) return null;
  const order = compareVersions(target.version, current);
  if (order === 0 && !allowSame) return `this installation already runs ${current}`;
  if (order < 0) return `${target.version} is older than ${current}: going back is \`veractl rollback\`, which returns to the release this one replaced`;
  if (target.from && compareVersions(current, target.from) < 0) return `${target.version} can only be reached from ${target.from} or newer: update to ${target.from} first`;
  return null;
}
