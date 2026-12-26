// The `skills` MCP server a machine's coding agent talks to, on the skills service's loopback port at
// `/v1/library/mcp`, behind the same bearer and the same signed identity as the library's HTTP routes. The head's machine relay is its
// only caller (`/api/machines/remote/skills/mcp`): it sets `x-vera-machine` after checking the machine's key, `x-vera-agent`
// from the client's header of that name and `x-vera-receives` from the machine's record, and a caller can set none of them.
// Every tool is the library's own function acting as that machine's agent, so the lint, the daily budget, the history and the rule that
// an agent proposes a change to the always-on text instead of making it are the library's, not this file's.
//
// Stateless: the identity is on every request, so no session is kept; `initialize` hands back an id only because a client expects one.
import { SkillError } from "./store.mjs";
import { HttpError, MAX_FOLDER_BODY, asText, filesOf, readJson, referencesOf, sendJson } from "./http-util.mjs";
import { createRpcHandler } from "./mcp-http.mjs";

const NAME = { type: "string", description: "Skill name: lowercase words joined by hyphens" };
const WHY = { type: "string", description: "One sentence: why this change" };
const DISTINCT_FROM = { type: "array", items: { type: "string" }, description: "Only after a refusal that named similar skills and this really is a different subject: the name of every skill it named, and say in why how this one differs" };
const REFERENCES = { type: "array", description: "The whole set of reference files; leave it out to keep the existing ones", items: { type: "object", properties: { name: { type: "string" }, content: { type: "string" } }, required: ["name", "content"], additionalProperties: false } };
const FILE = { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, contentBase64: { type: "string" } }, required: ["path"], additionalProperties: false };
const FILES = { type: "array", description: "The whole folder besides SKILL.md: { path, content } or { path, contentBase64 }; paths of letters, digits, . _ - in at most 4 folders, no dotfiles, no two paths that differ only by case; leave it out to keep the files the skill has", items: FILE };

/** `needs` is what the machine must receive (`x-vera-receives`) to use the tool. */
const TOOLS = [
  {
    name: "list_skills",
    needs: "skills",
    description: "List the skills of the person's library: name, description, who gets each (coding agents, which machines, which voices) and where it came from. Optionally filter by a word.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Case-insensitive word to look for in name or description" } }, additionalProperties: false },
  },
  {
    name: "get_skill",
    needs: "skills",
    description: "Read one skill of the library in full: description, audience, body and reference files.",
    inputSchema: { type: "object", properties: { name: NAME }, required: ["name"], additionalProperties: false },
  },
  {
    name: "write_skill",
    needs: "skills",
    description:
      "Create a skill or replace one in the person's library. Check list_skills first and prefer edit_skill on an existing skill: a new skill that repeats skills you already get (the library's, the product's, the team's) is refused, naming them. It passes the same lint as every skill and may be refused with reasons: read them and write it again. It reaches this machine's skills folder at the next sync (a few minutes, or at the next session start). A skill you write goes to the person's coding agents, on every machine unless you name machines; only the person chooses which voices of Vera get it.",
    inputSchema: {
      type: "object",
      properties: {
        name: NAME,
        description: { type: "string", description: "When to use it: what it does and the situations that call for it" },
        body: { type: "string", description: "The skill's instructions, in markdown, without the frontmatter" },
        references: REFERENCES,
        files: FILES,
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
    needs: "skills",
    description: "Replace one exact excerpt of one file of a skill (SKILL.md by default, frontmatter included, or a references/ file). old_text must match exactly one place.",
    inputSchema: {
      type: "object",
      properties: { name: NAME, file: { type: "string", description: "SKILL.md (default) or references/<file>" }, old_text: { type: "string" }, new_text: { type: "string" }, why: WHY },
      required: ["name", "old_text", "new_text", "why"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_skill",
    needs: "skills",
    description: "Remove a skill from the person's library. The person can undo it from the history.",
    inputSchema: { type: "object", properties: { name: NAME, why: WHY }, required: ["name", "why"], additionalProperties: false },
  },
  {
    name: "skill_history",
    needs: "skills",
    description: "The changes made to the library (or to one skill), newest first: when, by whom (the person, an agent of a machine, a run, the learner) and why.",
    inputSchema: { type: "object", properties: { name: NAME, limit: { type: "integer", minimum: 1, maximum: 100 } }, additionalProperties: false },
  },
  {
    name: "propose_rule_change",
    needs: "rules",
    description:
      "Propose a change to the person's always-on text: a rules file (rules/profile.md, rules/rules.md, rules/writing.md) or this machine's notes (machines/<machine id>/notes.md). You cannot change them yourself: the person sees the exact before and after and approves or refuses. before must match exactly one place in the current file (empty for an empty file).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "rules/profile.md, rules/rules.md, rules/writing.md or machines/<machine id>/notes.md" },
        before: { type: "string", description: "The exact current text to replace, empty to fill an empty file" },
        after: { type: "string", description: "The text that replaces it" },
        why: WHY,
      },
      required: ["target", "after", "why"],
      additionalProperties: false,
    },
  },
];

const ok = (text) => ({ text });
const fail = (text) => ({ isError: true, text });
const describeAudience = (a) => `${a.agents ? `coding agents (${a.machines === null ? "every machine" : a.machines.join(", ")})` : "no coding agents"}${a.voices.length ? `; voices: ${a.voices.join(", ")}` : ""}`;

/** The receives a request carries, from `x-vera-receives` (`memory,skills,rules`); a request without it is refused. */
function receivesOf(headers) {
  const raw = headers["x-vera-receives"];
  if (typeof raw !== "string") throw new HttpError(400, "x-vera-receives is required", "invalid");
  const have = new Set(raw.split(",").map((s) => s.trim()));
  return { memory: have.has("memory"), skills: have.has("skills"), rules: have.has("rules") };
}

/**
 * @param {{ resolve: (headers: Record<string, unknown>, capability?: string) => { lib: object, actor: object }, log?: (event: object) => void }} deps
 * @returns {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<void>}
 */
/** A skill an app wrote that the person has given to nobody: its words are not shown to a coding agent. */
const waitsForPerson = (skill) => Boolean(skill.origin?.startsWith("app:") && skill.audience?.agents === false && skill.audience.voices.length === 0);

export function createLibraryMcp({ resolve, log = () => {} }) {
  const definitions = TOOLS.map(({ needs: _needs, ...tool }) => tool);
  const needsOf = new Map(TOOLS.map((t) => [t.name, t.needs]));

  async function call(name, args, { headers }) {
    if (!needsOf.has(name)) return fail(`unknown tool: ${name}`);
    try {
      if (typeof headers["x-vera-machine"] !== "string") return fail("This server is for a machine's coding agent.");
      if (!receivesOf(headers)[needsOf.get(name)]) return fail(`This machine was not given ${needsOf.get(name)}.`);
      const write = name === "write_skill" || name === "edit_skill" || name === "delete_skill" || name === "propose_rule_change";
      const { lib, actor } = resolve(headers, write ? "skills.create" : undefined);
      const why = asText(args.why, "why");
      if (name === "list_skills") {
        const word = typeof args.query === "string" ? args.query.toLowerCase() : "";
        const rows = (await lib.list()).filter((s) => !waitsForPerson(s) && (!word || `${s.name} ${s.description}`.toLowerCase().includes(word)));
        if (rows.length === 0) return ok("No skills.");
        return ok(rows.map((s) => `- ${s.name} [${s.origin}; ${describeAudience(s.audience)}]: ${s.description}${s.error ? ` (unreadable: ${s.error})` : ""}`).join("\n"));
      }
      if (name === "get_skill") {
        const skill = await lib.get(asText(args.name, "name"));
        if (!skill || waitsForPerson(skill)) return fail(`No skill named "${args.name}".`);
        const refs = skill.referenceFiles.map((r) => `\n--- references/${r.name} ---\n${r.content}`).join("");
        return ok(`${skill.name} [${skill.origin}; ${describeAudience(skill.audience)}]\n${skill.description}\n\n${skill.body}${refs}`);
      }
      if (name === "write_skill") {
        const machines = args.machines === undefined ? undefined : args.machines;
        if (machines !== undefined && machines !== null && !(Array.isArray(machines) && machines.every((m) => typeof m === "string"))) return fail("machines must be a list of machine ids or null");
        const result = await lib.write(
          { name: asText(args.name, "name"), description: asText(args.description, "description"), body: asText(args.body, "body"), references: referencesOf(args.references), files: filesOf(args.files), audience: machines === undefined ? undefined : { machines } },
          actor,
          { why, distinctFrom: args.distinct_from },
        );
        log({ level: "info", msg: "library skill written by an agent", name: result.name, action: result.action });
        return ok(`${result.action === "unchanged" ? "No change" : result.action === "create" ? "Created" : "Updated"} ${result.name} (${describeAudience(result.audience)}). It reaches this machine's skills folder at the next sync.`);
      }
      if (name === "edit_skill") {
        const result = await lib.edit({ name: asText(args.name, "name"), file: asText(args.file, "file"), oldText: asText(args.old_text, "old_text"), newText: asText(args.new_text, "new_text") }, actor, { why });
        return ok(`${result.action === "unchanged" ? "No change" : "Updated"} ${result.name}. It reaches this machine's skills folder at the next sync.`);
      }
      if (name === "delete_skill") {
        const result = await lib.remove(asText(args.name, "name"), actor, { why });
        return ok(`Deleted ${result.name}. The person can undo it from the history.`);
      }
      if (name === "skill_history") {
        const limit = Number.isInteger(args.limit) ? args.limit : 20;
        const entries = await lib.history({ name: asText(args.name, "name"), limit });
        return ok(entries.length ? entries.map((e) => `${e.at} ${e.commit.slice(0, 8)} ${e.actor ?? "?"}${e.machine ? ` on ${e.machine}` : ""}: ${e.subject}${e.why ? ` (${e.why})` : ""}`).join("\n") : "No changes.");
      }
      const result = await lib.proposals.create({ target: asText(args.target, "target"), before: asText(args.before, "before") ?? "", after: asText(args.after, "after"), why }, actor);
      return ok(`Proposal ${result.id} is open. The person sees the exact change and decides; nothing changes before they approve it.`);
    } catch (err) {
      if (err instanceof HttpError) return fail(err.message);
      if (err instanceof SkillError) return fail([err.message, ...err.problems].join("\n- "));
      log({ level: "error", msg: "library mcp call failed", tool: name, error: String(err?.message ?? err) });
      return fail("The skills service could not do that.");
    }
  }

  const rpc = createRpcHandler({ serverName: "skills", tools: definitions, call });

  return async function handle(req, res) {
    if (req.method === "DELETE") {
      res.writeHead(204).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST, DELETE" }).end();
      return;
    }
    try {
      const msg = await readJson(req, MAX_FOLDER_BODY);
      const outcome = await rpc(msg, req.headers);
      if (outcome.notification) {
        res.writeHead(202).end();
        return;
      }
      const body = JSON.stringify(outcome.body);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(body), ...(outcome.sessionId ? { "mcp-session-id": outcome.sessionId } : {}) });
      res.end(body);
    } catch (err) {
      if (err instanceof HttpError) return sendJson(res, err.status, { jsonrpc: "2.0", id: null, error: { code: -32600, message: err.message } });
      throw err;
    }
  };
}
