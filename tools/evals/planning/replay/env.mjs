// The product around a replayed plan, in one process and with nothing to file on: the code reader's own tools over the case's
// repositories (`repo_*`, research included), the planning service's own tools over its store, gates, board reader, comparison
// and filer, with the tracker held in memory from the case's board. What stands in for the head is said where it does
// (docs/develop/evals-planning-replay.md, "What a replay leaves out").
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { chatStrings } from "../../../../src/render/chat-strings.mjs";
import { IDENTITY_HEADER } from "../../../../src/secrets/identity.mjs";
import { LIMITS as COPY_LIMITS } from "../../../../src/services/code-reader/copies.mjs";
import { CodeReaderError } from "../../../../src/services/code-reader/errors.mjs";
import { createGit } from "../../../../src/services/code-reader/git.mjs";
import { createReading } from "../../../../src/services/code-reader/read.mjs";
import { DEFAULT_RESEARCH_LIMITS } from "../../../../src/services/code-reader/research.mjs";
import { createRepoResearch, createReports } from "../../../../src/services/code-reader/research-tool.mjs";
import { createTools as createCodeTools } from "../../../../src/services/code-reader/tools.mjs";
import { createGateBroker } from "../../../../src/services/escalation/gate-store.mjs";
import { createBoardReader } from "../../../../src/services/planning/board.mjs";
import { createFiler } from "../../../../src/services/planning/filing/index.mjs";
import { createOverlapCheck } from "../../../../src/services/planning/overlap.mjs";
import { createPlans } from "../../../../src/services/planning/plans.mjs";
import { createPlanStore } from "../../../../src/services/planning/store.mjs";
import { createTools as createPlanTools } from "../../../../src/services/planning/tools.mjs";
import { createProcessRuntime } from "../../../../src/shared/runtime/runtime.mjs";

const WHO = Object.freeze({ userId: "owner", email: "owner@example.com", voice: "chat", project: "0".repeat(23) + "1" });
const CONVERSATION = "replay-chat";
const SKILLS = ["head", "shared"].map((audience) => new URL(`../../../../skills/${audience}/`, import.meta.url));

/** The code reader's functions over the case's bare repositories, each holding its commit and its past. */
export function localReader(repositories) {
  const reading = createReading(createGit({ runtime: createProcessRuntime() }), { maxFileBytes: COPY_LIMITS.maxFileBytes });
  const links = repositories.map(({ name, branch }, index) => ({ id: `repository-${index + 1}`, repositoryId: index + 1, fullName: name, branch, folder: "", state: "ok", private: true }));
  const copies = new Map(links.map((link, index) => [link.id, { gitDir: repositories[index].gitDir, head: repositories[index].commit, history: true, tooLarge: false }]));
  const copyOf = (id) => copies.get(id);
  const on =
    (read) =>
    async ({ repository, commit: asked, ...args }) =>
      read(copyOf(repository), await reading.resolve(copyOf(repository), asked), { ...args, folder: "" });
  return {
    links: async () => links,
    refresh: async ({ repository }) => reading.summary(copyOf(repository), copyOf(repository).head, ""),
    tree: on(reading.tree),
    search: on(reading.search),
    usages: on(reading.usages),
    read: on(reading.read),
    log: on(reading.log),
    changes: on(reading.changes),
    blame: on(reading.blame),
    grant: async () => {
      throw new CodeReaderError("unavailable", "pull requests cannot be read here");
    },
  };
}

/** A service's tool definitions as the Messages API takes them. */
const forModel = (definitions) => definitions.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema }));

/**
 * The code reader's tools as a voice has them. `complete` offers `repo_research`; the research reports are kept in `reports`.
 */
export function codeTools({ reader, complete, reports = createReports(), now = Date.now, language = "en" }) {
  const identityKey = randomBytes(32).toString("hex");
  const research = complete
    ? createRepoResearch({
        tenant: () => ({ codeReader: { research: DEFAULT_RESEARCH_LIMITS }, features: { planning: true } }),
        complete: async ({ identity: _identity, ...request }) => {
          const answer = await complete(request);
          const { input, cacheRead, cacheWrite, output } = answer.usage;
          return { content: answer.content, stopReason: answer.stopReason, usage: { inputTokens: input + cacheRead + cacheWrite, outputTokens: output }, costUsd: answer.costUsd };
        },
        reader,
        reports,
        identityKey: () => identityKey,
        words: chatStrings(language).codeResearch,
        now,
      })
    : undefined;
  const tools = createCodeTools({
    reader,
    authorize: () => ({ ok: true, caller: WHO }),
    pull: async () => {
      throw new CodeReaderError("unavailable", "pull requests cannot be read here");
    },
    research,
    now,
  });
  return { definitions: forModel(tools.definitions), call: (name, args, conversationId = CONVERSATION) => tools.call(name, args, { headers: { [IDENTITY_HEADER]: "replay" }, conversationId }) };
}

/** What `createPlanStore` uses of a MongoDB collection, in memory. */
function memoryCollection() {
  const docs = new Map();
  const matches = (doc, filter) => Object.entries(filter).every(([key, value]) => doc[key] === value);
  return {
    async insertOne(doc) {
      docs.set(doc._id, structuredClone(doc));
    },
    async findOne(filter) {
      return structuredClone([...docs.values()].find((doc) => matches(doc, filter)) ?? null);
    },
    find(filter) {
      let found = [...docs.values()].filter((doc) => matches(doc, filter));
      const cursor = {
        sort: () => ((found = found.sort((a, b) => b.updatedAt - a.updatedAt)), cursor),
        limit: (most) => ((found = found.slice(0, most)), cursor),
        toArray: async () => structuredClone(found),
      };
      return cursor;
    },
    async replaceOne(filter, doc) {
      const found = [...docs.values()].find((each) => matches(each, filter));
      if (!found) return { matchedCount: 0 };
      docs.set(found._id, structuredClone(doc));
      return { matchedCount: 1 };
    },
    async deleteMany(filter) {
      const found = [...docs.values()].filter((doc) => matches(doc, filter));
      for (const doc of found) docs.delete(doc._id);
      return { deletedCount: found.length };
    },
  };
}

const STATUS_TYPE = { done: "completed", canceled: "canceled", open: "unstarted" };

/**
 * The linked trackers as the head would reach them: one Linear project for each project of the case's board, answering only
 * what reading the board and looking at where a plan goes ask. Nothing can be written.
 */
function boardTransport(board) {
  // As Linear does, a list leaves an archived card out unless asked for it.
  const { cards } = board;
  const projects = [...new Set([...(board.projects ?? []).map((each) => each.name), ...cards.filter((card) => !card.archived).map((card) => card.project)])].filter(Boolean);
  if (!projects.length) projects.push("Backlog");
  const milestonesOf = (name) => (board.projects ?? []).find((each) => each.name === name)?.milestones ?? [];
  const idOf = (name) => `project-${projects.indexOf(name) + 1}`;
  const issueOf = (card) => ({
    id: card.key,
    identifier: card.key,
    title: card.title,
    status: card.status ?? card.state,
    statusType: card.statusType ?? STATUS_TYPE[card.state],
    url: card.url ?? `https://tracker.example.com/issue/${card.key}`,
    updatedAt: card.updatedAt ?? card.createdAt,
    description: card.summary ?? "",
    completedAt: card.state === "done" ? card.closedAt : undefined,
    canceledAt: card.state === "canceled" ? card.closedAt : undefined,
    projectMilestone: card.milestone ? { name: card.milestone } : undefined,
    team: { id: "team-1" },
  });
  const byProject = Map.groupBy(cards, (card) => idOf(card.project ?? projects[0]));
  const tools = {
    ListIssues({ view, filter, archiveMode, limit = 25, skip = 0 }) {
      const types = filter?.statusType?.$in;
      const all = (view.type === "Project" ? (byProject.get(view.projectId) ?? []) : cards)
        .filter((card) => archiveMode === "all" || !card.archived)
        .map(issueOf)
        .filter((issue) => !types || types.includes(issue.statusType))
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      return { issues: all.slice(skip, skip + limit), page: { hasMore: skip + limit < all.length } };
    },
    ListIssueLabels: ({ skip = 0, limit = 50 }) => {
      const labels = (board.labels ?? []).map((name) => ({ id: name, name }));
      return { issueLabels: labels.slice(skip, skip + limit), page: { hasMore: skip + limit < labels.length } };
    },
    list_milestones: ({ project }) => ({ milestones: milestonesOf(projects[Number(project.split("-")[1]) - 1]).map((name) => ({ id: name, name })) }),
    RetrieveEntities: ({ entities }) => ({
      entities: entities.map(({ type, id }) => (type === "Project" ? { id, name: projects[Number(id.split("-")[1]) - 1], teams: [{ id: "team-1" }] } : type === "Team" ? { id, name: "Team", estimateScale: { type: "fibonacci" } } : null)).filter(Boolean),
    }),
    GetCurrentUser: () => ({ organization: { subscription: { plan: "business" } } }),
  };
  const links = projects.map((name) => ({ server: "linear", kind: "linear", id: idOf(name), name, state: "ok", tools: Object.keys(tools) }));
  const refused = () => {
    throw Object.assign(new Error("a replay writes nothing"), { state: "denied" });
  };
  return {
    projects,
    links: async () => links,
    call: async ({ tool, args }) => (Object.hasOwn(tools, tool) ? tools[tool](args) : refused()),
    page: { read: async () => null, write: refused, remove: refused },
  };
}

/** The skills of the product a voice may load, by name. */
function skills() {
  const found = new Map();
  for (const audience of SKILLS) {
    for (const entry of readdirSync(audience, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const text = readFileSync(new URL(`${entry.name}/SKILL.md`, audience), "utf8");
      found.set(entry.name, { text, description: /^description:\s*(.*)$/m.exec(text)?.[1] ?? "" });
    }
  }
  return found;
}

const text = (value) => ({ isError: false, text: value });

/**
 * Everything the voice of a replayed chat calls, and what the replay reads of the plan afterwards.
 * @returns `{ tools, call(name, args), openQuestions(), answer(id, { answer, skip }), goOn(), plan(), direct }`
 */
export function createEnv({ spec, repositories, model, tmp, now }) {
  const complete = (role) => (request) => model.complete(role, request);
  const reports = createReports({ now });
  const reader = localReader(repositories);
  const code = codeTools({ reader, complete: complete("research"), reports, now, language: spec.language });

  const transport = boardTransport(spec.board);
  const readBoard = createBoardReader({ transport, now });
  const gates = createGateBroker({ dir: () => join(tmp, "gates"), now });
  const store = createPlanStore({ collection: async () => collection, now });
  const collection = memoryCollection();
  const strings = chatStrings(spec.language).planning;
  let input = null;
  const overlaps = createOverlapCheck({
    readBoard,
    complete: async ({ identity: _identity, ...request }) => {
      const answer = await model.complete("overlap", request);
      return { content: answer.content, usage: { inputTokens: answer.usage.input + answer.usage.cacheRead + answer.usage.cacheWrite, outputTokens: answer.usage.output } };
    },
  });
  const plans = createPlans({
    store,
    records: { list: async () => [{ id: WHO.project }] },
    gates,
    turn: async (turn) => {
      if (!turn.probe && !turn.cancel) input = turn.input;
      return { state: "done" };
    },
    filer: createFiler({ transport, readBoard, words: (language) => chatStrings(language).planning.filing, domain: "vera.example.com", now }),
    readBoard,
    overlaps,
    strings,
    now,
  });
  const planning = createPlanTools({
    plans,
    authorize: () => ({ ok: true, caller: WHO }),
    reports: async (id) => reports.get(id, { userId: WHO.userId, project: WHO.project })?.findings ?? null,
    board: true,
  });

  const library = skills();
  const direct = [];
  const own = [
    {
      name: "skill",
      description: `Load the instructions of a skill before doing what it covers. Skills:\n${[...library].map(([name, { description }]) => `- ${name}: ${description}`).join("\n")}`,
      inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    },
    {
      name: "save_issue",
      description: "Create a card on the project's linked tracker (the tracker connector).",
      inputSchema: {
        type: "object",
        properties: { title: { type: "string" }, description: { type: "string" }, project: { type: "string" }, milestone: { type: "string" }, labels: { type: "array", items: { type: "string" } }, estimate: { type: "integer" }, priority: { type: "integer" } },
        required: ["title"],
      },
    },
  ];
  const run = {
    skill: ({ name }) => (library.has(name) ? text(library.get(name).text) : { isError: true, text: `there is no skill ${String(name).slice(0, 64)}` }),
    // Kept for the score, written nowhere.
    save_issue: (args) => {
      const key = `NEW-${direct.length + 1}`;
      direct.push({ id: key, title: String(args.title ?? ""), body: String(args.description ?? "") });
      return text(JSON.stringify({ id: key, url: `https://tracker.example.com/issue/${key}` }));
    },
  };

  const definitions = [...forModel([...own, ...planning.definitions]), ...code.definitions];
  const isCode = new Set(code.definitions.map((tool) => tool.name));
  const isPlan = new Set(planning.definitions.map((tool) => tool.name));

  const mine = async () => (await store.find({ conversationId: CONVERSATION }))[0] ?? null;
  return {
    tools: definitions,
    direct,
    async call(name, args) {
      if (isCode.has(name)) return code.call(name, args);
      if (isPlan.has(name)) return planning.call(name, args, { headers: { [IDENTITY_HEADER]: "replay" }, conversationId: CONVERSATION });
      return run[name]?.(args ?? {}) ?? { isError: true, text: `unknown tool: ${String(name).slice(0, 64)}` };
    },
    plan: mine,
    async openQuestions() {
      return ((await mine())?.questions ?? []).filter((question) => question.answer === undefined && !question.skipped && !question.withdrawn && question.gate);
    },
    /** The person's answer to one question of the plan, as the question row takes it. */
    async answer(id, { answer, skip = false }) {
      const question = (await mine()).questions.find((each) => each.id === id);
      const open = question.options.length === 0;
      const value = skip && question.optional ? strings.skip : open ? strings.send : answer;
      const content = open && !skip ? { answer: question.optional ? strings.send : answer, ...(question.optional ? { text: answer } : {}) } : { answer: value };
      await gates.resolve({ gateId: question.gate, resolution: content.answer, answer: { action: "accept", content } });
    },
    /** The turn the answers start, as the service hands it to the head; null when the plan does not go on. */
    async goOn() {
      input = null;
      for (let tick = 0; tick < 3 && input === null; tick += 1) await plans.tick();
      return input;
    },
  };
}
