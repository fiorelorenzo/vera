// The skills tools the chat voices mount: list, understand usage, read, write, edit, delete, see history, change who gets a skill,
// and reflect on a conversation now. Every call acts as the person the head signed into it (`x-vera-identity`, audience
// `skills`) on that person's own library (`people/<key>/`): the person is read from the signed header with the
// service's authorizer, never from a tool argument, so a call with person A's identity writes into A's library and has no way to
// name B's. A call with no valid identity is refused.
//
// Two tiers, because the voice that mounts these is also the one that reads the web, mail and messages, so an injected
// instruction there is not a far-fetched case:
//
//   - `write_skill`, `edit_skill` and `delete_skill` change the person's own skills for the voice of the conversation: a new skill is
//     given to that voice alone, never to the coding agents, and an existing one keeps its audience. The worst a poisoned chat can do
//     is write into its own voice's catalog (bounded by the lint, the cap and the undo).
//   - `manage_voice_skill` is the one tool that changes WHO gets a skill (other voices, the coding agents, some machines) and the
//     one that undoes a change. The tenant declares it in `approval.ask`, so every call pauses for a click outside the model.
//
// The learner (learner.mjs) never goes through this file: it has its own, narrower, tool set.
import { userKeyOf } from "../../tenant/memory-bank.mjs";
import { SkillError, personActor } from "./store.mjs";
import { collectUsage } from "./usage.mjs";

const NAME = { type: "string", description: "Skill name (lowercase words joined by hyphens)" };
const text = (s) => ({ text: s });
const fail = (s) => ({ isError: true, text: s });
const day = (iso) => (iso ? String(iso).slice(0, 10) : "never");
const REFERENCES = { type: "array", items: { type: "object", properties: { name: { type: "string" }, content: { type: "string" } }, required: ["name", "content"] } };
const WRITE = "skills.create";

/** Who gets a skill, in one short phrase. */
const reach = (audience) => [audience.voices.length ? `voices ${audience.voices.join(",")}` : null, audience.agents ? `coding agents${audience.machines ? ` on ${audience.machines.join(",")}` : ""}` : null].filter(Boolean).join("; ") || "nobody";

/**
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createStore>} deps.store
 * @param {ReturnType<import("./mongo.mjs").createMongo>} deps.mongo
 * @param {ReturnType<import("./learner.mjs").createLearner>|null} deps.learner
 * @param {string[]} deps.voices      every voice of the tenant
 * @param {() => Record<string, string>} deps.agentIds  voice id -> agent id, read fresh each call
 * @param {(headers: Record<string, unknown>, capability?: string) => { ok: true, caller: { userId: string, email: string } } | { ok: false, status: number, reason: string }} deps.authorize
 *   the service's authorizer (`named` in server.mjs): the signed identity of the call, and the capability it must hold
 * @param {() => Promise<Array<{name: string, description: string, origin: "product"|"team", voices: string[]|null}>>} [deps.sharedSkills]
 *   the product's and the team's skills every person's voices get (`voices` null: every voice), shown beside the person's own
 * @param {(conversationId: string) => Promise<{agentId: string|null, userId: string|null}|null>} [deps.conversation]  the conversation's agent and user (default: the head's database)
 */
/** The tools a temporary chat may still call (`serveMcp`): every other one would keep something of the chat. */
export const TEMPORARY_READS = Object.freeze(["list_skills", "skill_usage", "get_skill", "skill_history"]);

export function createTools({ store, mongo, learner, voices, agentIds, authorize, sharedSkills = async () => [], conversation }) {
  const voiceEnum = { type: "string", enum: voices };
  const agentToVoice = () => Object.fromEntries(Object.entries(agentIds()).map(([voice, agent]) => [agent, voice]));

  const conversationOf =
    conversation ??
    (async (conversationId) => {
      const row = await (await mongo.db()).collection("conversations").findOne({ conversationId }, { projection: { agent_id: 1, user: 1 } });
      return row ? { agentId: row.agent_id ?? null, userId: row.user === undefined || row.user === null ? null : String(row.user) } : null;
    });

  /** The voice the conversation is with, read from the head's own record of it and only when it is this person's. */
  async function voiceOf(ctx, caller) {
    if (!ctx.conversationId) return null;
    try {
      const row = await conversationOf(ctx.conversationId);
      if (!row || row.userId === null || row.userId !== String(caller.userId)) return null;
      return agentToVoice()[row.agentId] ?? null;
    } catch {
      return null;
    }
  }

  const definitions = [
    {
      name: "list_skills",
      description: "List your skills (your own library): name, who gets each one, uses in the last 90 days, when it was last used and changed, and its description; then the product's and the team's skills your voices get, marked as such. Filter by voice or by a word. Skills are written automatically after non-trivial conversations; this is how to see what was kept.",
      inputSchema: { type: "object", properties: { voice: voiceEnum, query: { type: "string", description: "Case-insensitive word to look for in name or description" } }, additionalProperties: false },
    },
    {
      name: "skill_usage",
      description: "Understand how your skills are used. With no name: totals, the most used, the ones never used (with their age) and the split by voice. With a name: its uses, conversations, last use and recent changes.",
      inputSchema: { type: "object", properties: { name: NAME, days: { type: "integer", minimum: 1, maximum: 365, description: "Window, default 90" } }, additionalProperties: false },
    },
    {
      name: "get_skill",
      description: "Read one skill in full: description, who gets it, body and its references files. Your own skills first, then the team's.",
      inputSchema: { type: "object", properties: { name: NAME }, required: ["name"], additionalProperties: false },
    },
    {
      name: "write_skill",
      description:
        "Create one of your skills or replace one in full, on your request. A new skill is given to the voice of this conversation alone, never to the coding agents; a skill that exists keeps who gets it (changing that goes through manage_voice_skill). `description` is one line starting 'Use when' (the trigger, not the steps). `references` (optional) replaces the whole set of long-form files. Refused with reasons when the lint gate fails.",
      inputSchema: {
        type: "object",
        properties: { name: NAME, description: { type: "string" }, body: { type: "string" }, references: REFERENCES, why: { type: "string" } },
        required: ["name", "description", "body"],
        additionalProperties: false,
      },
    },
    {
      name: "edit_skill",
      description: "Replace one exact excerpt inside one of your skill files (SKILL.md by default, frontmatter included, or references/<file>.md). old_text must match exactly one place.",
      inputSchema: { type: "object", properties: { name: NAME, file: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" }, why: { type: "string" } }, required: ["name", "old_text", "new_text"], additionalProperties: false },
    },
    {
      name: "delete_skill",
      description: "Delete one of your skills. It stays recoverable from history.",
      inputSchema: { type: "object", properties: { name: NAME, why: { type: "string" } }, required: ["name"], additionalProperties: false },
    },
    {
      name: "manage_voice_skill",
      description:
        "Change who gets one of your skills, or undo a change, on your say-so; every call asks for a click first. action: audience (name, then any of voices: which voices get it, agents: whether your coding agents get it, machines: only these machines' agents, or null for all; what you leave out stays), revert (commit, from skill_history).",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["audience", "revert"] },
          name: NAME,
          voices: { type: "array", items: voiceEnum },
          agents: { type: "boolean" },
          machines: { type: ["array", "null"], items: { type: "string" } },
          commit: { type: "string" },
          why: { type: "string" },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
    {
      name: "skill_history",
      description: "What changed and why: the commits on one of your skills (or on all of them) with who made each one and from which conversation, plus what the learner decided recently on your conversations, including the ones it read and kept nothing from.",
      inputSchema: { type: "object", properties: { name: NAME, limit: { type: "integer", minimum: 1, maximum: 50 } }, additionalProperties: false },
    },
    {
      name: "reflect_now",
      description: "Run the reflection on one of your conversations immediately instead of waiting for it to go quiet: this one by default, or another by id. Skips the 'was it non-trivial' bar, not the daily limit.",
      inputSchema: { type: "object", properties: { conversation_id: { type: "string" } }, additionalProperties: false },
    },
  ];

  async function usageFor(days, userKey) {
    try {
      return await collectUsage({ mongo, days, agentToVoice: agentToVoice(), userKey });
    } catch (err) {
      return { error: String(err.message), byName: new Map(), totalSkillAccesses: 0, since: null };
    }
  }

  const meta = (ctx, why) => ({ conversationId: ctx.conversationId, why: why ?? "requested in chat" });
  const voicesOf = (skill) => skill.audience?.voices ?? [];

  const handlers = {
    async list_skills({ voice, query }, ctx, { lib, key }) {
      const [mine, usage, shared] = [await lib.list(voice ? { voice } : {}), await usageFor(90, key), await sharedSkills()];
      const q = String(query ?? "").toLowerCase();
      const matches = (s) => !q || `${s.name} ${s.description}`.toLowerCase().includes(q);
      const rows = mine.filter(matches);
      const others = shared.filter((s) => matches(s) && (!voice || s.voices === null || s.voices.includes(voice)));
      const size = `Your library: ${mine.length}/${lib.limits.perPerson} skills.`;
      const lines = rows.map((s) => {
        const u = usage.byName.get(s.name);
        return `- ${s.name} [${s.error ? "broken" : reach(s.audience)}; ${s.origin ?? "authored"}] uses(90d) ${u?.uses ?? 0}, last used ${day(u?.lastUsed)}, changed ${day(s.updatedAt)}${s.error ? ` (BROKEN: ${s.error})` : ""}\n  ${s.description}`;
      });
      const shown = others.map((s) => `- ${s.name} [${s.origin}${s.voices ? `; voices ${s.voices.join(",")}` : ""}]\n  ${s.description}`);
      if (!rows.length && !shown.length) return text(`No skills${voice || q ? " match" : " yet"}. ${size}`);
      return text(
        [
          `${rows.length} of your skill${rows.length === 1 ? "" : "s"}. ${size}${usage.error ? ` (usage unavailable: ${usage.error})` : ""}`,
          ...lines,
          shown.length ? `Product and team skills your voices get (not yours to change here):\n${shown.join("\n")}` : "",
        ].filter(Boolean).join("\n"),
      );
    },

    async skill_usage({ name, days = 90 }, ctx, { lib, key }) {
      const usage = await usageFor(days, key);
      if (usage.error) return fail(`Could not read usage: ${usage.error}`);
      const skills = await lib.list();
      if (name) {
        const skill = skills.find((s) => s.name === name);
        if (!skill) return fail(`No skill named "${name}".`);
        const u = usage.byName.get(name);
        const history = await lib.history({ name, limit: 5 });
        return text(
          [
            `${name} [${reach(skill.audience)}] created ${day(skill.createdAt)}, changed ${day(skill.updatedAt)}`,
            u ? `Last ${days} days: ${u.uses} use${u.uses === 1 ? "" : "s"} in ${u.conversations} conversation${u.conversations === 1 ? "" : "s"}, last used ${day(u.lastUsed)}. By voice: ${Object.entries(u.byVoice).map(([v, n]) => `${v} ${n}`).join(", ")}.` : `Last ${days} days: never used.`,
            `Recent changes:\n${history.map((h) => `  ${h.at.slice(0, 10)} ${h.commit.slice(0, 8)} ${h.subject}${h.actor ? ` (${h.actor})` : ""}${h.why ? `: ${h.why}` : ""}`).join("\n") || "  none"}`,
          ].join("\n"),
        );
      }
      const used = skills.map((s) => ({ s, u: usage.byName.get(s.name) }));
      const top = used.filter((x) => x.u).sort((a, b) => b.u.uses - a.u.uses).slice(0, 10);
      const never = used.filter((x) => !x.u).sort((a, b) => String(a.s.createdAt).localeCompare(String(b.s.createdAt)));
      const perVoice = voices.map((v) => `${v}: ${skills.filter((s) => voicesOf(s).includes(v)).length} skills, ${used.filter((x) => voicesOf(x.s).includes(v)).reduce((n, x) => n + (x.u?.byVoice[v] ?? 0), 0)} uses`).join("; ");
      return text(
        [
          `${skills.length} skills, ${usage.totalSkillAccesses} skill loads in the last ${days} days. ${perVoice}.`,
          top.length ? `Most used:\n${top.map((x) => `  ${x.s.name}: ${x.u.uses} in ${x.u.conversations} conversations, last ${day(x.u.lastUsed)}`).join("\n")}` : "Nothing has been used in this window.",
          never.length ? `Never used:\n${never.map((x) => `  ${x.s.name} (created ${day(x.s.createdAt)})`).join("\n")}` : "Every skill has been used at least once.",
          usage.totalSkillAccesses === 0 ? "Note: with zero recorded loads the usage signal may not be flowing yet; unused skills are not pruned until it is." : "",
        ].filter(Boolean).join("\n"),
      );
    },

    async get_skill({ name }, ctx, { lib }) {
      const skill = await lib.get(String(name ?? ""));
      if (skill) {
        const refs = skill.referenceFiles.map((r) => `\n--- references/${r.name} ---\n${r.content}`);
        return text([`name: ${skill.name}`, `gets it: ${reach(skill.audience)}`, `origin: ${skill.origin}`, `created ${day(skill.createdAt)}, changed ${day(skill.updatedAt)}`, `description: ${skill.description}`, "", skill.body, ...refs].join("\n"));
      }
      const team = await store.teamGet(String(name ?? "")).catch(() => null);
      if (!team) return fail(`No skill named "${name}".`);
      const refs = team.referenceFiles.map((r) => `\n--- references/${r.name} ---\n${r.content}`);
      return text([`name: ${team.name}`, "origin: team (every voice gets it; an administrator changes it)", `description: ${team.description}`, "", team.body, ...refs].join("\n"));
    },

    async write_skill(a, ctx, { lib, actor, caller }) {
      const existing = await lib.get(String(a.name ?? ""));
      let audience;
      if (!existing) {
        const voice = await voiceOf(ctx, caller);
        if (!voice) return fail("Refused: I cannot tell which voice this conversation is with, so I cannot say who gets a new skill; write it from inside a chat with one of the voices.");
        audience = { voices: [voice], agents: false };
      }
      const r = await lib.write({ name: a.name, description: a.description, body: a.body, references: a.references, audience }, actor, meta(ctx, a.why));
      return text(`${r.action === "unchanged" ? "No change to" : r.action === "create" ? "Created" : "Updated"} ${r.name} for ${reach(r.audience)}${r.commit ? ` (commit ${r.commit.slice(0, 8)})` : ""}. It reaches the voices' catalogs within seconds.`);
    },

    async edit_skill(a, ctx, { lib, actor }) {
      const r = await lib.edit({ name: String(a.name ?? ""), file: a.file, oldText: a.old_text, newText: a.new_text }, actor, meta(ctx, a.why));
      return text(`${r.action === "unchanged" ? "No change to" : "Edited"} ${r.name}${r.commit ? ` (commit ${r.commit.slice(0, 8)})` : ""}.`);
    },

    async delete_skill(a, ctx, { lib, actor }) {
      const r = await lib.remove(String(a.name ?? ""), actor, meta(ctx, a.why));
      return text(`Deleted ${r.name} (commit ${r.commit?.slice(0, 8)}). Reverting that commit brings it back.`);
    },

    // Gated by the tenant's `approval.ask`: reaching this handler means the person clicked.
    async manage_voice_skill(a, ctx, { lib, actor }) {
      switch (a.action) {
        case "audience": {
          const requested = {};
          if (a.voices !== undefined) requested.voices = a.voices;
          if (a.agents !== undefined) requested.agents = a.agents;
          if (a.machines !== undefined) requested.machines = a.machines;
          const r = await lib.setAudience(String(a.name ?? ""), requested, actor, meta(ctx, a.why));
          return text(`${r.name} now goes to ${reach(r.audience)}${r.action === "unchanged" ? " (it already did)" : ""}.`);
        }
        case "revert": {
          const r = await lib.revert(String(a.commit ?? ""), actor, meta(ctx, a.why));
          return text(`Reverted ${a.commit}. New commit ${r.commit.slice(0, 8)}.`);
        }
        default:
          return fail(`Unknown action "${a.action}": audience or revert.`);
      }
    },

    async skill_history({ name, limit = 15 }, ctx, { lib, key }) {
      const commits = await lib.history({ name, limit });
      const activity = name || !learner ? [] : learner.recentActivity(8, { key });
      const out = [`Changes${name ? ` to ${name}` : ""} (newest first):`];
      out.push(commits.length ? commits.map((h) => `  ${h.commit.slice(0, 8)} ${h.at.slice(0, 16).replace("T", " ")} ${h.subject}${h.actor ? ` [${h.actor}]` : ""}${h.why ? ` because ${h.why}` : ""}`).join("\n") : "  none");
      if (activity.length) {
        out.push("What the learner decided recently:");
        for (const a of activity) {
          out.push(a.kind === "reflection" ? `  ${a.at.slice(0, 16).replace("T", " ")} ${a.voice} conversation ${String(a.conversationId).slice(0, 8)}: ${a.learned ? `changed ${a.actions.map((x) => `${x.op} ${x.name}`).join(", ")}` : "kept nothing"}. ${a.summary}${a.proposals?.length ? ` Proposed to you: ${a.proposals.map((x) => x.file).join(", ")}.` : ""}` : a.kind === "review" ? `  ${a.at.slice(0, 16).replace("T", " ")} ${a.voice} review: ${a.summary}` : a.kind === "waiting" ? `  ${a.at.slice(0, 16).replace("T", " ")} ${a.voice} ${a.conversationId ? `conversation ${String(a.conversationId).slice(0, 8)}` : "review"} waits: ${a.summary}` : `  ${a.at.slice(0, 16).replace("T", " ")} pruned ${a.pruned.join(", ")}`);
        }
      }
      return text(out.join("\n"));
    },

    async reflect_now({ conversation_id }, ctx, { key }) {
      if (!learner) return fail("The learner is not running on this deployment.");
      const conversationId = conversation_id ?? ctx.conversationId;
      if (!conversationId) return fail("No conversation id: pass conversation_id, or call this from inside the conversation to reflect on.");
      const result = await learner.reflect({ conversationId, force: true, forKey: key });
      if (result.skipped) return text(`Skipped: ${result.skipped}.`);
      return text(`${result.learned ? `Reflected and changed: ${result.actions.map((x) => `${x.op} ${x.name}`).join(", ")}. ${result.summary}` : `Reflected and kept nothing. ${result.summary}`}${result.proposals?.length ? ` Proposed to you (Skills, Rules, Proposals): ${result.proposals.map((x) => x.file).join(", ")}.` : ""}`);
    },
  };

  /** What changes a library needs the capability to write: the reads need only the identity. */
  const WRITES = new Set(["write_skill", "edit_skill", "delete_skill", "manage_voice_skill"]);

  async function call(name, args, ctx) {
    const handler = handlers[name];
    if (!handler) return fail(`Unknown tool ${name}.`);
    const context = ctx ?? { conversationId: null, headers: {} };
    const checked = authorize(context.headers ?? {}, WRITES.has(name) ? WRITE : undefined);
    if (!checked.ok) return fail(checked.status === 403 ? "Refused: this account is not allowed to change skills." : "Refused: the skills tools act for the person signed in, and this call names no valid person.");
    let key;
    try {
      key = userKeyOf(checked.caller.userId);
    } catch {
      return fail("Refused: the skills tools act for the person signed in, and this call names no valid person.");
    }
    try {
      const out = await handler(args ?? {}, context, { key, caller: checked.caller, lib: store.library(key), actor: personActor(key) });
      return out.isError ? out : { isError: false, text: out.text };
    } catch (err) {
      if (err instanceof SkillError) return fail(`Refused: ${err.message}${err.problems.length ? `\n- ${err.problems.join("\n- ")}` : ""}`);
      return fail(`Failed: ${String(err?.message ?? err).slice(0, 300)}`);
    }
  }

  return { definitions, call };
}
