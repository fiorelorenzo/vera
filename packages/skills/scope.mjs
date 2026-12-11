// Scope is structural, not a prompt: a voice's agent document carries the list of skill ids it may
// see (`skills`, with `skills_scope: "selected"`), and LibreChat intersects the catalog, the
// `skill` tool and `read_file` with that list before the model is called. So a skill scoped to
// `acme` is not merely hidden from `chat`'s catalog: `chat`'s `skill` tool cannot resolve it.
//
// The list itself is computed by `@assistant/core/skills-scope.mjs` (shared with `sync-agents`);
// this module writes it onto the agent documents. It writes Mongo directly, one field, on
// purpose: the agents PATCH route pushes a full version snapshot (tool list included, hundreds
// of entries) for every call, and a learner that edits skills all week would grow that history
// without bound for a change that touches no tool. `sync-agents.mjs` writes the same list through
// the API when it runs, so the two never disagree.
import { skillIdsByVoice } from "@assistant/core/skills-scope.mjs";

export { skillIdsByVoice };

/**
 * @param {{mongo: ReturnType<import("./mongo.mjs").createMongo>, agentIds: Record<string, string>, skills: Array<{name: string, voices: string[]}>, voices: string[], log?: Function}} args
 * @returns {Promise<{updated: string[], unchanged: string[], missing: string[]}>}
 */
export async function applyAgentScopes({ mongo, agentIds, skills, voices, log = () => {} }) {
  const wanted = skillIdsByVoice(skills, voices);
  const agents = (await mongo.db()).collection("agents");
  const result = { updated: [], unchanged: [], missing: [] };
  for (const voice of voices) {
    const id = agentIds[voice];
    if (!id) {
      result.missing.push(voice);
      continue;
    }
    const doc = await agents.findOne({ id }, { projection: { skills: 1, skills_enabled: 1, skills_scope: 1 } });
    if (!doc) {
      result.missing.push(voice);
      continue;
    }
    const same = JSON.stringify([...(doc.skills ?? [])].sort()) === JSON.stringify(wanted[voice]);
    if (same && doc.skills_enabled === true && doc.skills_scope === "selected") {
      result.unchanged.push(voice);
      continue;
    }
    await agents.updateOne({ id }, { $set: { skills: wanted[voice], skills_enabled: true, skills_scope: "selected" } });
    result.updated.push(voice);
    log({ level: "info", msg: "agent skill scope updated", voice, skills: wanted[voice].length });
  }
  return result;
}
