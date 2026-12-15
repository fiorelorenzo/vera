// What the GitHub proof changes in the tenant file between `install.sh --skip-up` and the install that starts the services: it takes the memory, the
// watch, the pages and the other services the proof does not use out of the installation (and the voice's mounts of them), and names the one host the proof's
// GitHub stand-in answers on. Pure functions on a `yaml` Document, so the same code is run in the installation (`steps.mjs`) and tested against a scaffolded tenant.
import { isMap } from "yaml";

/** The features the proof turns off, and the servers (the voice's mounts) that go with them. What stays: the dispatch service, the Settings service and the container harness. */
export const TRIMMED_FEATURES = ["memory", "selfMonitor", "watch", "pages", "artifacts", "routineNotify", "escalation"];
export const TRIMMED_SERVERS = ["memory", "team-memory", "watch", "pages", "artifacts", "escalation"];

/** Turns the features off and removes their servers from the tenant and from each voice's mounts and kept tools. */
export function trimTenant(doc) {
  for (const flag of TRIMMED_FEATURES) if (doc.hasIn(["features", flag])) doc.setIn(["features", flag], false);
  const servers = doc.get("servers");
  if (servers) {
    for (let i = servers.items.length - 1; i >= 0; i -= 1) {
      const name = servers.items[i].get("name");
      if (TRIMMED_SERVERS.includes(name)) servers.items.splice(i, 1);
    }
  }
  const voices = doc.get("voices");
  for (const voice of voices?.items ?? []) {
    const mounts = voice.get("servers");
    if (mounts) mounts.items = mounts.items.filter((item) => !TRIMMED_SERVERS.includes(String(item.value ?? item)));
    const keep = voice.get("keep");
    if (isMap(keep)) for (const name of TRIMMED_SERVERS) keep.delete(name);
  }
  return doc;
}

/** `dispatch.repoHost`: the one host besides github.com the installation's repositories may be on. */
export function setRepoHost(doc, host) {
  doc.setIn(["dispatch", "repoHost"], host);
  return doc;
}

/** Declares roles: `[{ name, members, grants }]`: what a person of it needs to start a run (the capability). Replaces any list the file has. */
export function declareRoles(doc, roles) {
  doc.set("roles", roles.map((role) => ({ name: role.name, capabilities: {}, members: role.members, grants: role.grants })));
  return doc;
}
