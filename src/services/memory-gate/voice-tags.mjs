// Which tags a memory write carries, by the voice that makes it. A tenant mounts the one personal archive on every voice that needs it; a voice that works for
// a client says so in the tenant file (`voices[].client`), and the memory gate adds `client:<slug>` to everything that voice writes. The head tells the gate which agent a
// tool call is made for (the call's own `_meta`, set from the agent whose tool runs, which a tool argument cannot reach); this is the gate's half: the agent's voice is
// the one the agent sync recorded for it (`agents.json`, voice id -> agent id), and the voice's tags are the tenant file's. Nothing here reads a value the model controls.
//
// Both files are read again when they change (a new voice or a changed client takes effect without restarting the gate), and a file that cannot be read keeps the last
// good value: an agent the map does not know is then refused rather than guessed. An agent of a person's own is in no map and works for no client: what it writes
// goes to the person's one archive with no client tag (`../../tenant/own-voice.mjs`), and so does what the agent of somebody who is only in a team writes.
import { readFileSync, statSync } from "node:fs";
import { isClientVoiceOf, voiceTags } from "../../tenant/memory-bank.mjs";
import { OUTSIDER_AGENT_ID, ownVoiceOfAgent } from "../../tenant/own-voice.mjs";

/** A reader of `read()` that parses again only when the file's modification time or size changed. */
function watched(file, read) {
  let stamp = null;
  let value;
  return () => {
    let next;
    try {
      const stat = statSync(file);
      next = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return value;
    }
    if (next !== stamp) {
      try {
        value = read();
        stamp = next;
      } catch {
        /* a half-written file: the last good value stays, and the next call tries again */
      }
    }
    return value;
  };
}

/**
 * The gate's `voices` option: `(agentId) => string[] | null`. The tags of the voice that agent is (`client:<slug>` for a client's voice, none for any other or for an agent
 * of the person's own), or null for any other agent that is no voice the tenant has while the tenant has voices that work for clients (a write by it could not be tagged,
 * so the gate refuses it); with no client voice at all there is nothing to tag, and an unknown agent is untagged.
 *
 * @param {{ tenantFile: string, agentsFile: string, load: () => object }} options `load` parses the tenant file (`tenantFile` is what it reads: its change is what triggers a new `load`)
 */
export function createVoiceTags({ tenantFile, agentsFile, load }) {
  const tenant = watched(tenantFile, load);
  const agents = watched(agentsFile, () => JSON.parse(readFileSync(agentsFile, "utf8")));
  return (agentId) => {
    const current = tenant();
    if (!current) return null;
    if (agentId === OUTSIDER_AGENT_ID || ownVoiceOfAgent(agentId) !== undefined) return [];
    const voice = Object.entries(agents() ?? {}).find(([, id]) => id === agentId)?.[0];
    const own = voice === undefined ? null : voiceTags(current, voice);
    if (own !== null) return own;
    return (current.voices ?? []).some(isClientVoiceOf) ? null : [];
  };
}
