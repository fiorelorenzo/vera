// An installation in miniature for the planning tests: the real gate store, the real head side of a plan's turn
// (`tenantPlanTurn.js`) and the real plan service, over a database, a trigger queue and a chat held in memory. A restart is
// a new service over the same things.
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { createPlans } from "./plans.mjs";
import { createPlanStore } from "./store.mjs";
import { artifactsIn } from "./artifacts.mjs";
import { createBoardReader } from "./board.mjs";
import { createOverlapCheck } from "./overlap.mjs";
import { createFiler } from "./filing/index.mjs";
import { fakeLinear, madeBy } from "./filing/tracker.fixture.mjs";

const head = createRequire(import.meta.url)("../../../apps/librechat/api/server/services/tenantPlanTurn.js");

export const ADA = { userId: "a".repeat(24), email: "ada@example.com", project: "1".repeat(24), voice: "chat" };
export const BO = { userId: "b".repeat(24), email: "bo@example.com", project: ADA.project, voice: "chat" };
export const CY = { userId: "c".repeat(24), email: "cy@example.com", voice: "chat" };
export const CHAT = "11111111-2222-3333-4444-555555555555";
export const HOUR = 3600_000;
export const OTHER_CHAT = "99999999-2222-3333-4444-555555555555";

/** What `createPlanStore` uses of a MongoDB collection. */
function memoryCollection() {
  const docs = new Map();
  const matches = (doc, filter) => Object.entries(filter).every(([key, value]) => doc[key] === value);
  return {
    docs,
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

/** A head: one conversation per id, the running job, and the trigger queue, which is what a restart keeps. */
function memoryHead(clock) {
  const chat = (user) => ({ user, agent_id: "agent_chat", chatProjectId: ADA.project, messages: [{ messageId: "m1", parentMessageId: null, isCreatedByUser: true, text: "Plan it", createdAt: 1 }, { messageId: "m2", parentMessageId: "m1", isCreatedByUser: false, text: "Asked.", createdAt: 2 }] });
  const chats = new Map([[CHAT, chat(ADA.userId)], [OTHER_CHAT, chat(ADA.userId)]]);
  const jobs = new Map();
  const deliveries = new Map();
  const state = { chats, jobs, deliveries, outcome: {}, asked: 0, down: false };
  const getConvo = async (user, id) => (chats.get(id)?.user === user ? { conversationId: id, agent_id: chats.get(id).agent_id, chatProjectId: chats.get(id).chatProjectId } : null);
  const getMessages = async ({ conversationId }) => structuredClone(chats.get(conversationId)?.messages ?? []);
  const keyOf = (envelope) => `${envelope.deliveryId}/${envelope.target.agentId}/${envelope.target.conversationId}`;
  const deps = {
    getConvo,
    getMessages,
    getUser: async () => ({ role: "USER" }),
    getJob: async (id) => jobs.get(id) ?? null,
    // As the head's own builder does: the principal is kept by its user id.
    createEnvelope: ({ principal: { id, ...principal }, ...envelope }) => ({ ...envelope, principal: { userId: id, ...principal } }),
    keyOf,
    getDelivery: async (key) => deliveries.get(key) ?? null,
    async enqueue(envelope) {
      deliveries.set(keyOf(envelope), { status: "pending", envelope });
    },
    async retire(key) {
      if (deliveries.get(key)?.status === "pending") deliveries.get(key).status = "retired";
    },
  };
  state.turn = async (turn) => {
    // A look at whether the chat is there starts nothing: `asked` counts the turns asked for.
    if (!turn.probe && !turn.cancel) state.asked += 1;
    if (state.down) throw new Error("the head is restarting");
    const request = head.parseTurn(turn);
    if (request.error) throw new Error(request.error);
    const { admitted: _admitted, ...outcome } = await head.planTurn(request, deps);
    return outcome;
  };
  class ExecutionError extends Error {
    constructor(message, options) {
      super(message);
      Object.assign(this, options);
    }
  }
  const resolve = head.createPlanTurnResolver({ getJob: deps.getJob, getConvo, getMessages, leafOf: (messages) => messages.at(-1) ?? null, ExecutionError });
  /** The trigger engine's pass: a deferred delivery stays for the next one. */
  state.run = async () => {
    for (const [key, delivery] of deliveries) {
      if (delivery.status !== "pending") continue;
      const { conversationId } = delivery.envelope.target;
      let ready;
      try {
        ready = await resolve(delivery.envelope, { idempotencyKey: key });
      } catch (error) {
        if (!error.retryable) Object.assign(delivery, { status: "dead", lastError: { status: error.status, message: error.message } });
        continue;
      }
      delivery.status = "succeeded";
      if (ready.status === "settled") continue;
      const messages = chats.get(conversationId).messages;
      const note = { messageId: `n${messages.length}`, parentMessageId: ready.parentMessageId, isCreatedByUser: true, text: ready.input, createdAt: clock.at };
      messages.push(note, { messageId: `r${messages.length}`, parentMessageId: note.messageId, isCreatedByUser: false, text: "Going on.", createdAt: clock.at, ...state.outcome });
    }
  };
  state.notes = (id = CHAT) => chats.get(id).messages.filter((message) => message.isCreatedByUser && head.roundOf(message.text));
  return state;
}

/** `deps` are more of the plan service's own, such as the comparison with the board; `board: true` reads the fake tracker's. */
export function world(t, { board = false, ...deps } = {}) {
  const root = mkdtempSync(join(tmpdir(), "plans-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clock = { at: Date.parse("2026-03-02T09:00:00Z") };
  const now = () => clock.at;
  const gates = createGateBroker({ dir: () => join(root, "gates"), now });
  const collection = memoryCollection();
  const projects = new Map([[ADA.userId, [ADA.project]], [BO.userId, [ADA.project]], [CY.userId, []]]);
  const records = { list: async (userId) => (projects.get(userId) ?? []).map((id) => ({ id })) };
  const headSide = memoryHead(clock);
  const artifactsDir = join(root, "artifacts");
  const notices = [];
  const tracker = fakeLinear(clock);
  if (board) {
    deps.readBoard = createBoardReader({ transport: tracker.transport, now });
    deps.overlaps = createOverlapCheck({ readBoard: deps.readBoard, complete: async () => ({ content: [{ type: "text", text: "[]" }] }) });
  }
  const filer = () => createFiler({ transport: tracker.transport, words: (language) => chatStrings(language).planning.filing, domain: "vera.example.test", now });
  const strings = chatStrings("en").planning;
  const service = () => {
    const store = createPlanStore({ collection: async () => collection, now });
    // `during` runs inside a tick, after it has looked at the gates: what a tool call does while the tick is under way.
    const read = artifactsIn(artifactsDir);
    const artifacts = async () => {
      const during = it.during;
      it.during = null;
      await during?.();
      return read();
    };
    return { store, plans: createPlans({ store, records, gates, artifacts, turn: headSide.turn, filer: filer(), notify: (notice) => notices.push(notice), strings, now, ...deps }) };
  };
  const it = {
    clock,
    gates,
    collection,
    projects,
    head: headSide,
    notices,
    tracker: tracker.state,
    linear: tracker,
    artifactsDir,
    strings,
    during: null,
    get made() {
      return madeBy(tracker.state);
    },
  };
  Object.assign(it, service());
  it.restart = () => Object.assign(it, service());
  it.pending = async () => (await gates.list({ status: "pending" })).gates;
  it.answer = (gate, answer, content = {}) => gates.resolve({ gateId: gate.id, resolution: answer, answer: { action: "accept", content: { answer, ...content } } });
  /** A tick of the plan service, the trigger engine, the tick that reads how it went, and the filings it started. */
  it.settle = async () => {
    await it.plans.tick();
    await it.head.run();
    await it.plans.tick();
    await it.plans.idle();
  };
  return it;
}
