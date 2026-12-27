// `veractl config export|import|history|undo --tenant <id>`: the operator's side of the versioned tenant
// configuration. `tenant.yaml` is the same file the head's Settings area changes; every change either way is a commit in the
// tenant's own history, so an export is just the current file, an import is one more change (validated against the schema,
// credited to `--as`, applied like any other), and history and undo read the same commits the head shows.
//
// A shell on the box is the operator, who is bound by the schema but not by what the head may write (so an import may change the
// domain; the head may not), which is why these run the same code as the service with the "trusted" door open and no capability
// check. They need no service running.
import { readFileSync, writeFileSync } from "node:fs";
import { parseTenantText } from "../../tenant/tenant.mjs";
import { wireSettings } from "../../services/settings/wire.mjs";
import { CliError } from "./errors.mjs";
import { resolveTenant } from "./tenant-resolve.mjs";

const OPERATOR = (as) => ({ email: as ?? "operator@localhost", name: as ?? "operator" });

/**
 * @param {{ tenant: string, subcommand: "export"|"import"|"history"|"undo", file?: string, commit?: string, as?: string, limit?: string, json?: boolean, dryRun?: boolean }} args
 * @param {(line: string) => void} [log]
 * @param {{ executor?: object }} [injected] a test's stand-in for the host executor
 */
export async function runConfig({ tenant: tenantId, subcommand, file, commit, as, limit, json = false, dryRun = false }, log = console.log, injected = {}) {
  const { tenant, tenantDir } = resolveTenant(tenantId);
  const wired = await wireSettings({ tenant, tenantDir, can: () => true, executor: injected.executor });
  try {
    return await configCommand(wired, { tenantDir, subcommand, file, commit, as, limit, json, dryRun }, log);
  } finally {
    // With the database as the settings source a connection is open, which would keep the command from ending.
    await wired.close();
  }
}

async function configCommand({ settings, store, jobs }, { tenantDir, subcommand, file, commit, as, limit, json, dryRun }, log) {
  const caller = OPERATOR(as);

  if (subcommand === "export") {
    await store.snapshot();
    const text = readFileSync(`${tenantDir}/tenant.yaml`, "utf8");
    if (file) {
      writeFileSync(file, text);
      log(`wrote ${file}`);
    } else {
      process.stdout.write(text);
    }
    return { exitCode: 0 };
  }

  if (subcommand === "history") {
    await store.snapshot();
    const entries = await store.history({ limit: Number(limit ?? 20) });
    if (json) log(JSON.stringify(entries, null, 2));
    else for (const e of entries) log(`${e.id.slice(0, 10)}  ${e.at.slice(0, 19).replace("T", " ")}  ${e.kind.padEnd(8)}  ${e.author.email}  ${e.subject}${e.undone ? "  (undone)" : ""}`);
    return { exitCode: 0 };
  }

  if (subcommand === "import") {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      throw new CliError(`config import: ${file} could not be read (${err.code ?? err.message})`, { exitCode: 2 });
    }
    try {
      parseTenantText(text, file);
    } catch (err) {
      throw new CliError(err.message, { exitCode: 2 });
    }
    if (dryRun) {
      log(`[dry-run] ${file} is a valid tenant configuration; nothing was written`);
      return { exitCode: 0 };
    }
  }

  let result;
  try {
    result = subcommand === "import" ? await settings.importText(caller, readFileSync(file, "utf8")) : await settings.undo(caller, { commit }, { trusted: true });
  } catch (err) {
    throw new CliError(`${err.message}${err.problems?.length ? `\n${err.problems.map((p) => `  ${p.path ? `${p.path}: ` : ""}${p.message}`).join("\n")}` : ""}`, { exitCode: 1 });
  }
  if (result.unchanged) {
    log("nothing changed");
    return { exitCode: 0 };
  }
  log(`${subcommand === "import" ? "imported" : "undone"}: ${result.commit?.slice(0, 10)} (${result.summary.length} settings, applying as "${result.restart}")`);
  await jobs.idle();
  const job = jobs.get(result.job.id);
  for (const step of job.steps) log(`  ${step.status.padEnd(7)} ${step.label}`);
  log(job.message);
  return { exitCode: job.status === "failed" ? 1 : 0 };
}
