// A dispatched run and its person's library (LOR-925): what the run is given of it when it starts, and the tools it writes back with while it works.
//
//   - At the start, `view` asks the skills service for what the person's coding agents get (the skills given to them with no machine restriction, or restricted to the
//     machine the tenant names as its own box, each with every file, and the three always-on rules files). `src/agents/worker-skills.mjs` stages it for the
//     harness. Another person's library is not reachable: the service answers for the person the signed identity names.
//   - While it works, the run's own channel (`/worker/<id>`, `server.mjs`) offers the same seven tools a connected machine's agents have (`skills` on a machine): they call the
//     person's library as the actor `run:<person>/<run id>`, so the lint, the history and the one daily budget all the person's runs share are the library's. A run proposes
//     a change to the always-on text; only the person applies it.
//
// How the service is reached is how the artifacts service is (`run-artifacts.mjs`): its own origin and bearer (`SKILLS_API_KEY`), the person's identity signed for the audience
// `skills` with the identity key this server already holds, and the run's id in `x-assistant-run`, set here and never taken from the model's arguments.
import { signIdentity } from "../../secrets/identity.mjs";
import { ownerEmail } from "../../tenant/capabilities.mjs";
import { ownerUserIdOf } from "../../tenant/scope.mjs";
import { emailOfUser } from "./run-artifacts.mjs";

const NAME = { type: "string", description: "Skill name: lowercase words joined by hyphens" };
const WHY = { type: "string", description: "One sentence: why this change" };
const DISTINCT_FROM = { type: "array", items: { type: "string" }, description: "Only after a refusal that named similar skills and this really is a different subject: the name of every skill it named, and say in why how this one differs" };
const FILE = { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, contentBase64: { type: "string" } }, required: ["path"], additionalProperties: false };

export const RUN_LIBRARY_TOOLS = [
  {
    name: "list_skills",
    description: "List the skills of the library of the person this assignment is for: name, description, who gets each (coding agents, which machines, which voices of the assistant), where it came from and its files. Optionally filter by a word.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Case-insensitive word to look for in the name or the description" } }, additionalProperties: false },
  },
  {
    name: "get_skill",
    description: "Read one skill of that library in full: description, audience, body, reference files and every other file of its folder (a binary file is listed by path and size).",
    inputSchema: { type: "object", properties: { name: NAME }, required: ["name"], additionalProperties: false },
  },
  {
    name: "write_skill",
    description:
      "Create a skill in that library or replace one, as this assignment. Check list_skills first and prefer edit_skill on an existing skill: a new skill that repeats skills the person's agents already get (the library's, the product's, the team's) is refused, naming them. It passes the same lint as every skill and may be refused with reasons: read them and write it again. `files` is the whole folder besides SKILL.md (scripts, templates, notes; at most 40 files and 2,000,000 bytes with SKILL.md); leave it out to keep the files the skill has. A skill you write goes to the person's coding agents on every machine unless you name machines; only the person chooses which voices get it. Changes are limited per day.",
    inputSchema: {
      type: "object",
      properties: {
        name: NAME,
        description: { type: "string", description: "When to use it: starts with `Use when`, names the situation, not the steps" },
        body: { type: "string", description: "The skill's instructions, in markdown, without the frontmatter" },
        references: { type: "array", description: "The whole set of flat references/*.md files; leave it out to keep the existing ones", items: { type: "object", properties: { name: { type: "string" }, content: { type: "string" } }, required: ["name", "content"], additionalProperties: false } },
        files: { type: "array", description: "The whole folder besides SKILL.md: { path, content } or { path, contentBase64 }; paths of letters, digits, . _ - in at most 4 folders, no dotfiles, no two paths that differ only by case", items: FILE },
        machines: { type: ["array", "null"], items: { type: "string" }, description: "Only these machine ids get it; null or absent: every machine of the person" },
        distinct_from: DISTINCT_FROM,
        why: WHY,
      },
      required: ["name", "description", "body", "why"],
      additionalProperties: false,
    },
  },
  {
    name: "edit_skill",
    description: "Replace one exact excerpt of one file of a skill (SKILL.md by default, frontmatter included, or any text file of its folder). old_text must match exactly one place.",
    inputSchema: {
      type: "object",
      properties: { name: NAME, file: { type: "string", description: "SKILL.md (default) or the path of a text file of the skill" }, old_text: { type: "string" }, new_text: { type: "string" }, why: WHY },
      required: ["name", "old_text", "new_text", "why"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_skill",
    description: "Delete one skill of that library. It can be undone by the person from the history.",
    inputSchema: { type: "object", properties: { name: NAME, why: WHY }, required: ["name", "why"], additionalProperties: false },
  },
  {
    name: "skill_history",
    description: "The recent changes to that library (or to one skill): who made each, when, and why, newest first.",
    inputSchema: { type: "object", properties: { name: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 50 } }, additionalProperties: false },
  },
  {
    name: "propose_rule_change",
    description:
      "Propose a change to the person's always-on text: one of rules/profile.md, rules/rules.md, rules/writing.md, or machines/<machine id>/notes.md. You cannot make the change: the person sees the exact before and after text and decides. `before` must match exactly one place in the file (empty for an empty file).",
    inputSchema: {
      type: "object",
      properties: { target: { type: "string", description: "rules/profile.md, rules/rules.md, rules/writing.md or machines/<machine id>/notes.md" }, before: { type: "string" }, after: { type: "string" }, why: WHY },
      required: ["target", "after", "why"],
      additionalProperties: false,
    },
  },
];

/** Every key a tool may be called with, so an argument nothing reads is refused instead of ignored. */
const ARGS = Object.fromEntries(RUN_LIBRARY_TOOLS.map((t) => [t.name, Object.keys(t.inputSchema.properties)]));

/** A refusal of the service as one error: what it said, then each reason. */
function refusal(answer, status) {
  const problems = (answer?.problems ?? []).map((p) => (typeof p === "string" ? p : p?.message)).filter(Boolean);
  return new Error([answer?.message ?? `the skills service refused (status ${status})`, ...problems].join("\n- "));
}

/** A skill as a run reads it: text files as text, a binary only by its path and size. */
function readable(skill) {
  const files = (skill.files ?? []).map((f) => (f.content !== undefined ? { path: f.path, size: f.size, content: f.content } : { path: f.path, size: f.size, binary: true }));
  return { name: skill.name, description: skill.description, audience: skill.audience, origin: skill.origin, body: skill.body, files };
}

/** Which kinds of run are given the library, its view at the start and its tools while they work: a research run has no repository and is given neither (it is given no product skills either). */
export const offersLibrary = (kind) => kind !== "research";

/**
 * @param {{ baseUrl: string | (() => string), token: () => string, tenant: () => object, identityKey?: () => string | null, fetchFn?: typeof fetch }} deps
 *   `baseUrl` is the skills service's origin (`http://127.0.0.1:8323`), or a function that gives it, called at each request so a port changed in the tenant file is followed; `token` its bearer,
 *   read per call; `tenant` the served tenant as it is now.
 */
export function createRunLibrary({ baseUrl, token, tenant, identityKey = () => null, fetchFn = fetch }) {
  function headers(runId, userId) {
    const current = tenant();
    const email = userId ? emailOfUser(current, userId) : ownerEmail(current);
    const uid = userId ?? ownerUserIdOf(current);
    const key = identityKey();
    if (!email || !uid || !key) throw new Error("this assignment's person cannot be identified to the skills service");
    return { authorization: `Bearer ${token()}`, "content-type": "application/json", "x-assistant-run": runId, "x-assistant-identity": signIdentity({ uid, email, aud: "skills" }, key) };
  }
  async function request(method, path, runId, userId, body) {
    const origin = typeof baseUrl === "function" ? baseUrl() : baseUrl;
    const res = await fetchFn(`${origin.replace(/\/+$/, "")}${path}`, { method, headers: headers(runId, userId), ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60_000) });
    const text = await res.text();
    let answer;
    try {
      answer = text ? JSON.parse(text) : {};
    } catch {
      answer = { message: text.slice(0, 200) };
    }
    if (!res.ok || answer.ok === false) throw refusal(answer, res.status);
    return answer;
  }

  return {
    /**
     * What this run's person's coding agents get of their library: `{ skills: [{ name, origin, files }], rules: { profile, rules, writing } }`, for the person the run is for.
     * @param {{ machine?: string | null }} [options]  the installation's own box, when the tenant names one: its skills are given too
     */
    async view(runId, userId, { machine = null } = {}) {
      return await request("GET", `/v1/library/view${machine ? `?machine=${encodeURIComponent(machine)}` : ""}`, runId, userId);
    },

    /** One of `RUN_LIBRARY_TOOLS`, as the run's person's library answers it. */
    async call(runId, userId, name, args = {}) {
      const extra = Object.keys(args).filter((k) => !ARGS[name]?.includes(k));
      if (extra.length) throw new Error(`unknown argument(s): ${extra.map((k) => k.slice(0, 40)).join(", ")}`);
      const send = (method, path, body) => request(method, path, runId, userId, body);
      switch (name) {
        case "list_skills": {
          const { skills } = await send("GET", "/v1/library/skills");
          const word = String(args.query ?? "").toLowerCase();
          const rows = skills.filter((s) => !word || `${s.name} ${s.description}`.toLowerCase().includes(word));
          return { count: rows.length, skills: rows.map((s) => ({ name: s.name, description: s.description, audience: s.audience, origin: s.origin, files: (s.files ?? []).map((f) => f.path) })) };
        }
        case "get_skill": {
          if (typeof args.name !== "string") throw new Error("name is required");
          return readable(await send("GET", `/v1/library/skills/${encodeURIComponent(args.name)}`));
        }
        case "write_skill": {
          if (typeof args.name !== "string") throw new Error("name is required");
          const { name: skill, why, machines, distinct_from: distinctFrom, ...rest } = args;
          const result = await send("PUT", `/v1/library/skills/${encodeURIComponent(skill)}`, { ...rest, why, distinctFrom, ...(machines !== undefined ? { audience: { machines } } : {}) });
          return { action: result.action, name: result.name, files: result.files, commit: result.commit };
        }
        case "edit_skill": {
          if (typeof args.name !== "string") throw new Error("name is required");
          const result = await send("POST", `/v1/library/skills/${encodeURIComponent(args.name)}/edit`, { file: args.file, oldText: args.old_text, newText: args.new_text, why: args.why });
          return { action: result.action, name: result.name, commit: result.commit };
        }
        case "delete_skill": {
          if (typeof args.name !== "string") throw new Error("name is required");
          const result = await send("DELETE", `/v1/library/skills/${encodeURIComponent(args.name)}`);
          return { action: result.action, name: result.name, commit: result.commit };
        }
        case "skill_history": {
          const params = new URLSearchParams();
          if (args.name !== undefined) params.set("name", String(args.name));
          if (args.limit !== undefined) params.set("limit", String(Math.min(Math.max(Number(args.limit) || 20, 1), 50)));
          return await send("GET", `/v1/library/history${params.size ? `?${params}` : ""}`);
        }
        case "propose_rule_change": {
          const result = await send("POST", "/v1/library/proposals", { target: args.target, before: args.before ?? "", after: args.after, why: args.why });
          return { id: result.id, state: result.state, note: "The person sees the exact change and decides; nothing has changed yet." };
        }
        default:
          throw new Error(`unknown tool: ${name}`);
      }
    },
  };
}
