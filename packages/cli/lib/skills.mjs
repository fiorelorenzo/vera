// `assistant skills forget-database-copies --tenant <id> [--dry-run] [--discard-files]` (LOR-920): the operator's one step after the skills
// service moved every person's skills into their own library. At its start the service COPIED each personal skill of the head's
// database into its author's library and recorded, per person, whether every document has its skill there (`/status`, `migration`).
// This command deletes the database copies of the people whose copy is recorded as complete, and prints what it deletes. Nothing
// calls it automatically: until it is run, the documents stay (the head stops reading them as soon as the copy is complete, but a
// backup of the database is the owner's to take first).
//
// The skills service does the deleting (it holds the database connection and the record); this command is its caller, on the service's
// loopback port with the same bearer `doctor` uses. A person whose skills left files the library could not carry is skipped unless
// `--discard-files` says those files may go with the documents.
import { readFileSync } from "node:fs";
import { clientsDir as installClientsDir } from "@assistant/core/install.mjs";
import { resolveCredentialPath } from "@assistant/core/render-env.mjs";
import { CliError } from "./errors.mjs";
import { resolveTenant } from "./tenant-resolve.mjs";

/**
 * @param {{ tenant: string, dryRun?: boolean, discardFiles?: boolean, out?: (line: string) => void, clientsDir?: string,
 *   fetchFn?: typeof fetch, tokenFn?: () => string }} args  `fetchFn` and `tokenFn` exist so a test can run the command against a fake service
 * @returns {Promise<{ exitCode: number, result: object }>}
 */
export async function runSkillsForgetDatabaseCopies({ tenant: tenantId, dryRun = false, discardFiles = false, out = console.log, clientsDir = installClientsDir(), fetchFn = fetch, tokenFn }) {
  const { tenant } = resolveTenant(tenantId);
  if (!tenant.features.skills || !tenant.skills) throw new CliError(`skills: tenant "${tenant.id}" does not enable the skills feature`, { exitCode: 2 });
  let token;
  try {
    token = (tokenFn ?? (() => readFileSync(resolveCredentialPath(clientsDir, tenant, tenant.credentials.SKILLS_API_KEY), "utf8")))().trim();
  } catch (err) {
    throw new CliError(`skills: no SKILLS_API_KEY file to authenticate with (${err.code ?? err.message})`, { exitCode: 2 });
  }
  let body;
  try {
    const res = await fetchFn(`http://127.0.0.1:${tenant.skills.port}/v1/migration/forget-database-copies`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ dryRun, discardFiles }),
      signal: AbortSignal.timeout(60_000),
    });
    body = await res.json();
    if (!res.ok || !body.ok) throw new CliError(`skills: the service refused: ${body.message ?? `status ${res.status}`}`, { exitCode: 1 });
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(`skills: the skills service is unreachable: ${err.message}`, { exitCode: 1 });
  }
  let deleted = 0;
  for (const person of body.people) {
    if (person.skipped) out(`skipped ${person.key}: ${person.skipped}`);
    else if (!person.deleted.length) out(`nothing to delete for ${person.key}`);
    else {
      deleted += person.deleted.length;
      out(`${dryRun ? "would delete" : "deleted"} ${person.deleted.length} skill${person.deleted.length === 1 ? "" : "s"} of ${person.key}: ${person.deleted.join(", ")}${person.filesLeft ? ` (and ${person.filesLeft} file${person.filesLeft === 1 ? "" : "s"} the library could not carry)` : ""}`);
    }
    for (const k of person.kept ?? []) out(`kept ${k.name} of ${person.key}: ${k.reason}`);
  }
  out(`${dryRun ? "dry run: nothing deleted; " : ""}${deleted} database ${deleted === 1 ? "copy" : "copies"} ${dryRun ? "would go" : "deleted"}`);
  return { exitCode: 0, result: body };
}
