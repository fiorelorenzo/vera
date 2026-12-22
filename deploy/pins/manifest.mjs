// The manifest (`deploy/pins/manifest.json`) is the one list of what this repository pins: for each tool where it is pinned (`sites`), where its newest release is found (`source`) and
// how the checksum or digest the pin records is computed (`hashes`, `image`). `sources.mjs` reads the origin, `sites.mjs` reads and rewrites the files, `bump.mjs` opens the pull
// requests. A tool is added by writing one entry here: nothing in the code names a tool.
//
//   id (the key)   names the branch `bump/<id>-<version>`: lower case, digits and hyphens, and never the start of another id followed by a hyphen
//   scope          the Conventional Commits scope of the pull request, one of `commits.scopes` of `.github/workflow.json`
//   changelog      the link the pull request gives for the move: {from} and {version}; a floating tag has no version and gives a page that lists it
//   notes          what a reviewer must do that CI does not (read an upstream's migration notes, re-read a table): the pull request's "look at twice" section
//   checksums      the release's own signed checksum list (`url`, its detached CMS `signature`, the `signer`'s certificate subject): `hashes` then name an `asset` of
//                  the list instead of a `url`, the signature is verified and nothing else is downloaded
//   card           optional, this tool's own card instead of the `--card` the run is given
//   versionPattern in `source`, holds the tool to a line of versions (pnpm to 9, Meilisearch to its 1.35 patches)
//   post           commands run after the rewrite, for the files a person would regenerate (`{ cwd, run: [argv...] }`: a lockfile)
import { readFileSync } from "node:fs";
import { groupNames } from "./sites.mjs";

const KINDS = {
  "github-release": { needs: ["repo"], gives: ["version"] },
  "github-tag": { needs: ["repo"], gives: ["version", "commit", "commit7"] },
  npm: { needs: ["package"], gives: ["version", "integrity"] },
  "url-listing": { needs: ["url", "pattern"], gives: ["version"] },
  json: { needs: ["url", "path"], gives: ["version"] },
  "dockerhub-tags": { needs: ["repository", "name"], gives: ["version"] },
  "floating-tag": { needs: [], gives: [] },
};

export function loadManifest(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** The tools as a list, each with its id. */
export const toolsOf = (manifest) => Object.entries(manifest.tools).map(([id, tool]) => ({ id, ...tool }));

/** The names a tool's sites may capture: what its source gives, the digest of its image and each of its hashes. */
export function providedNames(tool) {
  return new Set([...(KINDS[tool.source?.kind]?.gives ?? []), ...(tool.image ? ["digest"] : []), ...Object.keys(tool.hashes ?? {})]);
}

/** Every way the manifest is wrong, as sentences; an empty list is a manifest the code can run. `scopes` are the commit scopes of `.github/workflow.json`. */
export function problemsOf(manifest, scopes) {
  const out = [];
  const ids = Object.keys(manifest.tools ?? {});
  if (!ids.length) out.push("tools: there is no tool");
  for (const a of ids) for (const b of ids) if (a !== b && b.startsWith(`${a}-`)) out.push(`${a}: its branches bump/${a}-<version> would also match ${b}'s; rename one`);
  for (const [id, tool] of Object.entries(manifest.tools ?? {})) {
    const say = (m) => out.push(`${id}: ${m}`);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) say("the id is lower case letters, digits and hyphens");
    if (!scopes.includes(tool.scope)) say(`scope ${JSON.stringify(tool.scope)} is not one of the scopes of .github/workflow.json`);
    if (tool.card !== undefined && !/^[A-Z]+-\d+$/.test(tool.card)) say(`card ${JSON.stringify(tool.card)} is not a tracker card id`);
    const kind = KINDS[tool.source?.kind];
    if (!kind) {
      say(`source.kind ${JSON.stringify(tool.source?.kind)} is not one of ${Object.keys(KINDS).join(", ")}`);
      continue;
    }
    for (const key of kind.needs) if (!tool.source[key]) say(`source.${key} is missing for ${tool.source.kind}`);
    if (tool.source.versionPattern) {
      try {
        new RegExp(tool.source.versionPattern);
      } catch {
        say("source.versionPattern is not a regular expression");
      }
    }
    if (tool.source.kind === "floating-tag" && !tool.image) say("a floating tag needs the image whose digest is the pin");
    if (tool.image && (!tool.image.ref || !tool.image.tag)) say("image needs ref and tag");
    if (tool.checksums && !(tool.checksums.url && tool.checksums.signature && tool.checksums.signer)) say("checksums needs url, signature and signer");
    for (const [name, spec] of Object.entries(tool.hashes ?? {})) {
      const from = tool.checksums ? "asset" : "url";
      if (!spec[from]) say(`hashes.${name} needs ${from === "url" ? "a url" : "an asset of the checksum list"}`);
    }
    if (tool.source.kind !== "floating-tag" && !tool.changelog) say("changelog is missing");
    if (!tool.sites?.length) {
      say("there is no site");
      continue;
    }
    const provided = providedNames(tool);
    const captured = new Set();
    for (const site of tool.sites) {
      if (!site.file || !site.pattern) {
        say("a site needs file and pattern");
        continue;
      }
      try {
        new RegExp(site.pattern, "gmd");
      } catch {
        say(`the pattern ${site.pattern} is not a regular expression`);
        continue;
      }
      const names = groupNames(site.pattern);
      if (!names.length) say(`the pattern ${site.pattern} captures nothing`);
      for (const n of names) {
        captured.add(n);
        if (!provided.has(n)) say(`the pattern ${site.pattern} captures ${n}, which ${tool.source.kind} does not give`);
      }
    }
    if (tool.source.kind === "floating-tag" ? !captured.has("digest") : !captured.has("version")) say(`no site captures ${tool.source.kind === "floating-tag" ? "digest" : "version"}`);
    for (const name of Object.keys(tool.hashes ?? {})) if (!captured.has(name)) say(`hashes.${name} is computed but no site records it`);
    for (const p of tool.post ?? []) if (!p.cwd || !Array.isArray(p.run) || !p.run.length) say("a post step is { cwd, run: [argv] }");
  }
  return out;
}

export function validate(manifest, scopes) {
  const problems = problemsOf(manifest, scopes);
  if (problems.length) throw new Error(`deploy/pins/manifest.json:\n- ${problems.join("\n- ")}`);
}
