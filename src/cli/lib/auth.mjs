// `veractl auth sync-account|link-accounts|bind-owner --tenant <id>`: what an installation with company sign-in (`auth.kind: oidc`) needs beside the sign-in itself.
//
//   sync-account              makes the local account the installation's syncs sign in with (a password only it knows, in `librechat-login` in the credentials), or finds it made.
//                             `veractl install --auth oidc` does it; an installation that changes kind runs it first.
//   link-accounts [--dry-run] for an installation that changes from email and password to company sign-in: every password account but the sync account becomes the provider's, so the
//                             person's first sign-in through the provider finds it by its email and keeps its data. Refuses until the sync account signs in.
//   bind-owner                once the owner has signed in through the provider: makes them an administrator of the head and records their id in the tenant file. `veractl up` runs it too.
//
// Changing an installation to company sign-in is: edit `tenant.yaml` (docs/self-host/tenants.md, "Company sign-in"), `sync-account`, `link-accounts`, `veractl up`, the owner signs in, `bind-owner`.
import { join } from "node:path";
import { realExec } from "../../install/cli.mjs";
import { HEAD_CONTAINER, ensureSyncAccount, linkPasswordAccounts } from "../../install/oidc-accounts.mjs";
import { bindOwner } from "../../install/owner-binding.mjs";
import { credentialRootFor } from "../../render/render-env.mjs";
import { clientsDir } from "../../tenant/install.mjs";
import { defaultOutDir, rememberedAgentIds } from "./render.mjs";
import { CliError } from "./errors.mjs";
import { resolveTenant } from "./tenant-resolve.mjs";

const USAGE = "usage: veractl auth sync-account --tenant <id>\n       veractl auth link-accounts --tenant <id> [--dry-run]\n       veractl auth bind-owner --tenant <id>";

function parse(argv) {
  const [sub, ...rest] = argv;
  if (!["sync-account", "link-accounts", "bind-owner"].includes(sub)) throw new CliError(`auth: unknown subcommand "${sub ?? ""}".\n${USAGE}`, { exitCode: 2 });
  const flags = { sub, tenant: undefined, dryRun: false };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--tenant") flags.tenant = rest[++i];
    else if (arg === "--dry-run" && sub === "link-accounts") flags.dryRun = true;
    else throw new CliError(`auth ${sub}: unexpected argument "${arg}".\n${USAGE}`, { exitCode: 2 });
  }
  if (!flags.tenant) throw new CliError(`auth ${sub}: --tenant <id> is required.\n${USAGE}`, { exitCode: 2 });
  return flags;
}

/**
 * @param {string[]} argv the arguments after `auth`
 * @param {{ out?: (line: string) => void, env?: NodeJS.ProcessEnv, exec?: typeof realExec, fetchImpl?: typeof fetch }} [deps]
 * @returns {Promise<number>} the exit code
 */
export async function runAuthCommand(argv, { out = console.log, env = process.env, exec = realExec, fetchImpl = fetch } = {}) {
  const flags = parse(argv);
  const { tenant, tenantDir } = resolveTenant(flags.tenant);
  if (tenant.auth.kind !== "oidc") {
    throw new CliError(`auth ${flags.sub}: tenant ${tenant.id} has auth.kind "${tenant.auth.kind}": set auth.kind: oidc in its tenant.yaml first (docs/self-host/tenants.md, "Company sign-in")`, { exitCode: 2 });
  }
  const credentialDir = credentialRootFor(tenant, clientsDir(env));
  const base = env.LIBRECHAT_URL ?? "http://127.0.0.1:3080";
  const docker = (args, input) => exec("docker", args, { input });

  if (flags.sub === "sync-account") {
    const account = await ensureSyncAccount({ tenant, credentialDir, container: HEAD_CONTAINER, docker });
    out(account.created ? `made the sync account ${account.email}; its login is in ${join(credentialDir, "librechat-login")}` : `the sync account ${account.email} exists; its login is in ${join(credentialDir, "librechat-login")}`);
    return 0;
  }
  if (flags.sub === "link-accounts") {
    // The voices belong to whoever the last sync signed in as, and only their author may edit one (the head refuses everyone else, an administrator included): when
    // that author is an account about to stop signing in, the sync account takes them.
    const agentIds = Object.values(rememberedAgentIds(defaultOutDir(tenant.id))).filter((id) => typeof id === "string" && id !== "");
    const { linked, adopted, dryRun } = await linkPasswordAccounts({ tenant, credentialDir, container: HEAD_CONTAINER, base, docker, agentIds, dryRun: flags.dryRun, fetchImpl });
    out(linked.length === 0 ? "no password account to link" : `${dryRun ? "would link" : "linked"} ${linked.length} password account(s) to the provider: ${linked.join(", ")}`);
    if (adopted.length > 0) out(dryRun ? `would hand ${adopted.length} voice(s) to the sync account` : `the sync account is now the author of ${adopted.length} voice(s), so \`veractl up\` can write them`);
    if (!dryRun && linked.length > 0) out(`each signs in through the provider from now on; run \`veractl up --tenant ${tenant.id}\` so the head renders company sign-in`);
    return 0;
  }
  const result = await bindOwner({ tenant, tenantFile: join(tenantDir, "tenant.yaml"), credentialDir, base, container: HEAD_CONTAINER, docker, log: out, fetchImpl });
  if (!result.bound) {
    out(`the owner is not bound yet: ${result.reason}`);
    return 1;
  }
  if (result.changedFile) out(`${join(tenantDir, "tenant.yaml")} changed: commit it in your tenants repository`);
  return 0;
}
