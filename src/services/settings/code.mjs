// What the head may change of Vera Code (docs/develop/servers/settings.md, "What the head may change"), judged value by value: an entry added whole
// asks for what each of its values asks for, and publishing to production by itself is its own decision.
import { compileRun } from "../../../runner/compile.mjs";
import { appCredentials } from "../../tenant/tenant.mjs";
import { CAPABILITY, policyFor } from "./fields.mjs";

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Every value under `value`, as paths below `at`; an empty block or list is a value of its own. */
function leaves(value, at) {
  const entries = Array.isArray(value) ? value.map((each, i) => [i, each]) : isRecord(value) ? Object.entries(value) : [];
  return entries.length ? entries.flatMap(([key, each]) => leaves(each, [...at, key])) : [at];
}

const valueAt = (object, path) => path.reduce((node, key) => node?.[key], object);

/** A project whose handoffs reach production with nobody asked, as what decides what is published and what it has to pass first; null for every other. */
function publishing(project) {
  const production = project.delivery?.production;
  if (production?.mode !== "auto" || !production.trigger || production.trigger === "none") return null;
  // The whole delivery, since a preview of the branch production deploys from publishes too, and every gate before it.
  return JSON.stringify([project.delivery, project.checks ?? [], project.ci ?? true, project.proofs ?? {}, project.repos, project.installation, project.team ?? null, project.label ?? null]);
}

/** What says which cards a project takes by itself, or null where it takes none. */
function taking(project, projects) {
  if (!project.takeReady) return null;
  // One with no team takes the teams no other project of its tracker names, so theirs are part of it.
  const others = project.team ? null : projects.filter((each) => each.installation === project.installation && each.team).map((each) => each.team).sort();
  return JSON.stringify([project.installation, project.team ?? null, project.label ?? null, project.repos, others]);
}

/** The names of `credentials` that Vera Code's settings point at. */
export const codeRefsOf = (config) =>
  [
    ...(config.code?.installations ?? []).flatMap((installation) => appCredentials(installation?.app ?? {})),
    ...(config.code?.projects ?? []).map((project) => project?.credential),
    config.code?.githubApp?.privateKey,
    config.code?.githubApp?.clientSecret,
  ].filter((ref) => typeof ref === "string");

/**
 * `{ capabilities, problems }` of the changed `paths` under `code`: what they need, and what the head is not let change.
 *
 * @param {object} before - the parsed tenant file as it is.
 * @param {object} after - as it would be.
 * @param {Set<string>} own - the credentials that are the installation's own (`installationRefs`).
 */
export function codeChange(before, after, paths, own) {
  const capabilities = new Set();
  const problems = [];
  const refused = new Set();
  for (const path of paths) {
    const value = valueAt(after, path) ?? valueAt(before, path);
    for (const leaf of leaves(value, path)) {
      const policy = policyFor(leaf);
      if (policy.editable) capabilities.add(policy.capability);
      else refused.add(leaf.join("."));
    }
  }
  for (const at of refused) problems.push({ path: at, message: "Vera Code's port and run images are set by whoever runs the server, not from Settings." });

  const had = new Set(codeRefsOf(before));
  for (const ref of codeRefsOf(after)) {
    if (own.has(ref) && !had.has(ref)) problems.push({ path: "code", message: `the credential ${ref} belongs to the installation and Vera Code is not pointed at it from the head` });
  }

  // The App's key has lines, which the head's environment cannot hold: its entry goes with the App that named it.
  const key = before.code?.githubApp?.privateKey;
  const named = JSON.stringify({ ...after, credentials: undefined });
  if (key && after.credentials?.[key] !== undefined && !named.includes(`"${key}"`)) problems.push({ path: "code.githubApp", message: `remove the credential ${key} in the same change: nothing uses it once the App no longer does` });

  const published = new Map((before.code?.projects ?? []).map((project) => [project.id, publishing(project)]));
  for (const project of after.code?.projects ?? []) {
    const now = publishing(project);
    // Turning it on, or changing what it then publishes, is for who manages the people.
    if (now !== null && now !== published.get(project.id)) capabilities.add(CAPABILITY.users);
  }
  const took = new Map((before.code?.projects ?? []).map((project) => [project.id, taking(project, before.code.projects)]));
  for (const project of after.code?.projects ?? []) {
    const now = taking(project, after.code.projects);
    if (now !== null && now !== took.get(project.id)) capabilities.add(CAPABILITY.users);
  }
  return { capabilities, problems };
}

/** What a run would refuse of the agent's settings, said when they are saved instead of on a card hours later. */
export function agentProblems(before, after) {
  const problems = [];
  const changed = (a, b) => JSON.stringify(a ?? null) !== JSON.stringify(b ?? null);
  const defaults = after.code?.agent ?? {};
  const was = new Map((before.code?.projects ?? []).map((project) => [project.id, project.agent]));
  const check = (path, project) => {
    try {
      compileRun({ defaults, project });
    } catch (error) {
      // An installation that has said nothing of the agent yet is not told that a model is missing.
      const set = Object.keys(defaults).length > 0 || Object.keys(project).length > 0;
      // Anything but a refusal is a fault of ours, and is not told as the person's.
      if (!error.sentences) throw error;
      const reasons = error.sentences.filter((_, i) => set || !error.differences[i].startsWith("models.roles.default"));
      problems.push(...reasons.map((message) => ({ path, message })));
    }
  };
  const everyOne = changed(before.code?.agent, after.code?.agent);
  if (everyOne && !(after.code?.projects ?? []).length) check("code.agent", {});
  for (const [index, project] of (after.code?.projects ?? []).entries()) {
    if (everyOne || changed(was.get(project.id), project.agent)) check(`code.projects[${index}].agent`, project.agent ?? {});
  }
  return problems;
}
