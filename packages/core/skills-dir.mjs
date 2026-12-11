// Where a tenant's skills repo working copy lives on the host. One function, three callers
// (`packages/skills/server.mjs` writes it, `packages/cli/lib/render.mjs` bind-mounts it into the
// head, `sync-agents.mjs` reads it to compute each voice's scope), so they cannot disagree.
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// `home` is the home `~` expands against. On the compose profile the skills service runs as the services' home, not the
// administrator's, so every caller outside that service passes `svcHomeFor(tenant, env)`.
export function skillsDirFor(tenant, home = homedir()) {
  const configured = tenant.skills?.dir ?? `~/.local/share/assistant/${tenant.id}/skills`;
  return configured === "~" || configured.startsWith("~/") ? join(home, configured.slice(1)) : configured;
}

// The home the skills service resolves `~` against: the services' home on the compose profile (`ASSISTANT_SVC_HOME`, else the
// directory called `home` beside the administrator's, as `composeProfileLines` defaults it), the process's own elsewhere.
export function skillsHomeFor(tenant, env = process.env, home = homedir()) {
  return tenant.deploy?.profile === "compose" ? (env.ASSISTANT_SVC_HOME ?? join(dirname(home), "home")) : home;
}
