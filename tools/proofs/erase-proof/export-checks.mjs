// What the export of one of the two invented people has to hold and must not, judged over the unpacked archive (`../erase-proof.mjs`). The markers are the
// erasure's (`checks.mjs`): what was put in for Ada carries `zzada-` or `keptada-`, what was put in for Bea `zzbea-`. No installation is needed here.
import { beas, gone, stays } from "./checks.mjs";

/** Store → what Ada's export holds of what was put in for her. */
export const EXPECTED = {
  account: [gone("account"), "zzada-account-outside-app"],
  chats: [gone("chats")],
  creations: [gone("creations")],
  "shared-projects": [gone("shared-projects"), stays("shared-projects")],
  grants: [gone("grants")],
  usage: [gone("usage")],
  machines: [gone("machines")],
  channels: [gone("channels")],
  memory: [gone("memory")],
  files: [gone("files")],
  "sandbox-logs": [gone("sandbox-logs")],
  artifacts: [gone("artifacts"), stays("artifacts")],
  pages: [gone("pages")],
  projects: [gone("projects"), stays("projects")],
  skills: [gone("skills")],
  watches: [gone("watches")],
  plans: [gone("plans")],
  questions: [gone("questions")],
  "delegated-work": [gone("delegated-work")],
  browsers: ["ada-browsing"],
  "linked-accounts": [gone("linked-accounts"), stays("linked-accounts"), "zzada-linked-accounts-item@example.test"],
  connectors: [gone("connectors")],
  roster: ["proof-staff"],
};

/** What this proof cannot put in, and why. */
export const EXPORT_UNPROVEN = { "shared-memory": "what a person added to the shared memory takes a model to be retained; a unit test shows only theirs taken" };

/**
 * @param {{ stores: Array<{ id: string, export?: string }>, text: (needle: string) => string[], who: "ada" | "bea", others: string[], secrets: string[] }} input
 *   `text(needle)`: the files of the unpacked archive that name it, in their content or their name; `others` what names the other person; `secrets` every
 *   secret value of the installation and of the two
 * @returns {string[]} what is wrong, nothing when the archive is right
 */
export function judgeExport({ stores, text, who, others, secrets }) {
  const failures = [];
  const exported = stores.filter((store) => store.export).map((store) => store.id);
  for (const id of exported) if (!EXPECTED[id] && !EXPORT_UNPROVEN[id]) failures.push(`${id}: the export gives it and the proof looks for nothing of it`);
  if (who === "ada") {
    for (const id of exported) for (const needle of EXPECTED[id] ?? []) if (text(needle).length === 0) failures.push(`${id}: Ada's export holds nothing that says ${needle}`);
  } else {
    for (const id of ["chats", "files", "memory", "pages", "projects", "artifacts", "skills"]) if (text(beas(id)).length === 0) failures.push(`${id}: Bea's export holds nothing of hers`);
  }
  for (const needle of others) {
    const found = text(needle);
    if (found.length > 0) failures.push(`${who === "ada" ? "Ada" : "Bea"}'s export names the other person (${needle}) in ${found[0]}`);
  }
  for (const secret of secrets) {
    const found = text(secret);
    // Never the value itself in a log: where it is found says enough.
    if (found.length > 0) failures.push(`${who === "ada" ? "Ada" : "Bea"}'s export holds a secret (${secret.slice(0, 4)}…) in ${found[0]}`);
  }
  return failures;
}
