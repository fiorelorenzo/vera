// What a tenant file says for nothing where the head has one builder, the Agents page (`VERA_OWN_AGENTS`): `access.agents`
// decides where agents are made, and there is nothing left to decide. The file still loads; `veractl doctor` and Settings say
// to remove the line. The switch is the head's, so it is read where the head reads it, in the environment rendered for it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

/** The files of a state directory the head's container takes its environment from, the later winning (`deploy/compose/compose.yml`). */
const HEAD_ENV_FILES = ["librechat.env", "secrets.env"];

const readText = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return "";
    throw err;
  }
};

/**
 * Whether the installation of `stateDir` runs with one builder: the head's `VERA_OWN_AGENTS` is `true`.
 * @param {string} stateDir
 * @param {NodeJS.ProcessEnv} [env] what a caller that runs with the head's own environment sees
 */
export function ownAgentsOn(stateDir, env = process.env) {
  let value = env.VERA_OWN_AGENTS;
  for (const file of HEAD_ENV_FILES) value = readText(join(stateDir, file)).match(/^VERA_OWN_AGENTS=(.*)$/m)?.[1] ?? value;
  return value?.trim() === "true";
}

/**
 * The `access.agents` line a tenant file still holds, or null where it holds none. `roles` are the roles that name a bit of the
 * old builder, which the file is refused with once the line is gone (`tenant.mjs`, "access.agents is central").
 * @param {string} tenantDir
 * @returns {{ roles: string[] } | null}
 */
export function agentsModeLine(tenantDir) {
  const file = parseYaml(readText(join(tenantDir, "tenant.yaml")));
  if (file?.access?.agents === undefined) return null;
  const builds = (role) => role.capabilities?.AGENTS?.includes("CREATE") || role.capabilities?.MARKETPLACE?.includes("USE");
  return { roles: (file.roles ?? []).filter((role) => !role.admin && builds(role)).map((role) => role.name) };
}

/** The sentence `veractl doctor` prints for that line. */
export const agentsModeAdvice = ({ roles }) =>
  `access.agents does nothing here, since every person makes agents on the Agents page: remove the line from tenant.yaml${roles.length === 0 ? "" : `, together with AGENTS.CREATE and MARKETPLACE.USE of ${roles.map((name) => `the role "${name}"`).join(" and ")}, which the file is refused with once the line is gone`}`;
