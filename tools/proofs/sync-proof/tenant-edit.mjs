// What the sync proof changes in the tenant file between `install.sh --skip-up` and the install that starts the services: it takes the memory, the
// watch, the pages and the other services the proof does not use out of the installation (and the voice's mounts of them). Pure functions on a `yaml` Document, so the same code is run in the installation (`steps.mjs`) and tested against a scaffolded tenant.
import { isMap } from "yaml";

/** The features the proof turns off, and the servers (the voice's mounts) that go with them. What stays: the Settings service. */
export const TRIMMED_FEATURES = ["memory", "selfMonitor", "watch", "pages", "artifacts", "routineNotify", "escalation"];
export const TRIMMED_SERVERS = ["memory", "team-memory", "watch", "pages", "artifacts", "escalation"];

/** The two servers of the memory feature: the person's archive and the group's. */
export const MEMORY_SERVERS = ["memory", "team-memory"];

/**
 * Turns the features off and removes their servers from the tenant and from each voice's mounts and kept tools. With `memory`, the memory feature and its two servers stay (Hindsight and the memory
 * gate run in the installation, and the voices mount the archives). Another proof that keeps other services names its own lists.
 */
export function trimTenant(doc, { memory = false, off = TRIMMED_FEATURES, drop = TRIMMED_SERVERS } = {}) {
  const features = memory ? off.filter((flag) => flag !== "memory") : off;
  const trimmedServers = memory ? drop.filter((name) => !MEMORY_SERVERS.includes(name)) : drop;
  for (const flag of features) if (doc.hasIn(["features", flag])) doc.setIn(["features", flag], false);
  const servers = doc.get("servers");
  if (servers) {
    for (let i = servers.items.length - 1; i >= 0; i -= 1) {
      const name = servers.items[i].get("name");
      if (trimmedServers.includes(name)) servers.items.splice(i, 1);
    }
  }
  const voices = doc.get("voices");
  for (const voice of voices?.items ?? []) {
    const mounts = voice.get("servers");
    if (mounts) mounts.items = mounts.items.filter((item) => !trimmedServers.includes(String(item.value ?? item)));
    const keep = voice.get("keep");
    if (isMap(keep)) for (const name of trimmedServers) keep.delete(name);
  }
  return doc;
}
