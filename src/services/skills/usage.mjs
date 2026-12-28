// What a skill is worth is whether it is ever reached for. LibreChat records every model-side
// skill load as a `tool_call` part in the assistant message (`skill` with `{skillName}`, and
// `read_file` on `skills/<name>/...` for a bundled file) and every `$name` invocation or
// always-apply prime on the message itself (`manualSkills`, `alwaysAppliedSkills`). Reading those
// back is the whole usage signal: no counter is kept anywhere, so it cannot drift from the
// conversations it summarises, and deleting a conversation removes its uses with it.
import { ownVoiceOfAgent } from "../../tenant/own-voice.mjs";

const SKILL_TOOLS = ["skill", "read_file"];

function parseArgs(args) {
  if (args && typeof args === "object") return args;
  if (typeof args !== "string" || !args.trim()) return {};
  try {
    return JSON.parse(args);
  } catch {
    return {};
  }
}

/** The skill a tool call reached for, or null when it was not a skill access. */
export function skillOfToolCall(name, args) {
  const a = parseArgs(args);
  if (name === "skill") return typeof a.skillName === "string" ? a.skillName : null;
  if (name === "read_file") {
    const path = a.file_path ?? a.path ?? "";
    const m = /^skills\/([^/]+)\//.exec(String(path));
    return m ? m[1] : null;
  }
  return null;
}

const nameOf = (entry) => (typeof entry === "string" ? entry : typeof entry?.name === "string" ? entry.name : null);

/**
 * @param {{mongo: ReturnType<import("./mongo.mjs").createMongo>, days?: number, agentToVoice?: Record<string, string>, userKey?: string}} args
 *   `userKey`: count only the messages of this person (the head's user id), so one person's numbers never include another's.
 * @returns {Promise<{since: string, byName: Map<string, {uses: number, conversations: number, lastUsed: string|null, byVoice: Record<string, number>}>, totalSkillAccesses: number}>}
 */
export async function collectUsage({ mongo, days = 90, agentToVoice = {}, userKey }) {
  const db = await mongo.db();
  const since = new Date(Date.now() - days * 86_400_000);
  const cursor = db.collection("messages").find(
    {
      createdAt: { $gte: since },
      ...(userKey ? { user: String(userKey) } : {}),
      $or: [{ "content.tool_call.name": { $in: SKILL_TOOLS } }, { manualSkills: { $exists: true, $ne: [] } }, { alwaysAppliedSkills: { $exists: true, $ne: [] } }],
    },
    { projection: { conversationId: 1, createdAt: 1, content: 1, manualSkills: 1, alwaysAppliedSkills: 1 } },
  );

  /** @type {Array<{name: string, conversationId: string, at: Date}>} */
  const hits = [];
  for await (const msg of cursor) {
    const seen = new Set(); // one use per skill per message, however many files it read
    for (const part of msg.content ?? []) {
      if (part?.type !== "tool_call") continue;
      const skill = skillOfToolCall(part.tool_call?.name, part.tool_call?.args);
      if (skill && !seen.has(skill)) {
        seen.add(skill);
        hits.push({ name: skill, conversationId: msg.conversationId, at: msg.createdAt });
      }
    }
    for (const entry of [...(msg.manualSkills ?? []), ...(msg.alwaysAppliedSkills ?? [])]) {
      const skill = nameOf(entry);
      if (skill && !seen.has(skill)) {
        seen.add(skill);
        hits.push({ name: skill, conversationId: msg.conversationId, at: msg.createdAt });
      }
    }
  }

  const convoIds = [...new Set(hits.map((h) => h.conversationId))];
  const agentByConvo = new Map();
  if (convoIds.length) {
    const rows = await db.collection("conversations").find({ conversationId: { $in: convoIds } }, { projection: { conversationId: 1, agent_id: 1 } }).toArray();
    for (const row of rows) agentByConvo.set(row.conversationId, row.agent_id);
  }

  const byName = new Map();
  const convosByName = new Map();
  for (const hit of hits) {
    const entry = byName.get(hit.name) ?? { uses: 0, conversations: 0, lastUsed: null, byVoice: {} };
    entry.uses += 1;
    const iso = new Date(hit.at).toISOString();
    if (!entry.lastUsed || iso > entry.lastUsed) entry.lastUsed = iso;
    const agentId = agentByConvo.get(hit.conversationId);
    /* An agent of the person's own is no voice of the installation's, and this service holds no name for it. */
    const voice = agentToVoice[agentId] ?? (ownVoiceOfAgent(agentId) ? "a personal agent" : "unknown");
    entry.byVoice[voice] = (entry.byVoice[voice] ?? 0) + 1;
    byName.set(hit.name, entry);
    const set = convosByName.get(hit.name) ?? new Set();
    set.add(hit.conversationId);
    convosByName.set(hit.name, set);
  }
  for (const [name, set] of convosByName) byName.get(name).conversations = set.size;
  return { since: since.toISOString(), byName, totalSkillAccesses: hits.length };
}
