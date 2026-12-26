// The planning tools of a voice. Who is calling (the person, the voice and the project of the chat) comes only from the
// head's signed identity header, the chat from the call's own metadata, never from an argument.
import { IDENTITY_HEADER } from "../../secrets/identity.mjs";
import { CARD_KINDS } from "../code/card-labels.mjs";
import { PlanError } from "./error.mjs";
import { LIMITS, viewOf } from "./plan.mjs";
import { CHOICES, TREE } from "./tree.mjs";

const ok = (value) => ({ isError: false, text: JSON.stringify(value, null, 2) });
const fail = (text) => ({ isError: true, text });
const schema = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });

const PLAN = { type: "string", description: "A plan's id. Leave it out in the chat the plan was started in." };
const SOURCE = {
  type: "object",
  description: "Code at a commit ({ repository, commit, path, line }), a check run on it ({ repository, commit, command }), a web address ({ url }) or a project page ({ page }).",
  properties: { repository: { type: "string" }, commit: { type: "string" }, path: { type: "string" }, line: { type: "integer" }, command: { type: "string" }, url: { type: "string" }, page: { type: "string" } },
  additionalProperties: false,
};

const CARD_PROPERTIES = {
  id: { type: "string", description: "Yours and short, like c1. Keep it for the life of the plan: it is how you change that card." },
  milestone: { type: "string", description: "The id of its milestone." },
  before: { type: "string", description: "The id of the card it goes before, to place it among others." },
  title: { type: "string" },
  body: { type: "string", description: "What is observed, what is needed and when it is done, in markdown." },
  estimate: { type: ["integer", "null"], description: `Points, from 0 to ${TREE.estimate}.` },
  kind: { type: "string", enum: CARD_KINDS },
  area: { type: "string", description: "The team's area label for the part of the product. Left out, the areas of `beside`." },
  after: { type: "array", items: { type: "string" }, description: "Ids of the cards it waits for." },
  overlaps: {
    type: ["object", "null"],
    description: "The existing card it repeats or touches, when you found one. The person picks what to do with it.",
    properties: { id: { type: "string" }, title: { type: "string" }, url: { type: "string" }, choice: { type: "string", enum: CHOICES, description: "What you recommend." } },
    additionalProperties: false,
  },
};

/**
 * @param {object} deps
 * @param {ReturnType<import("./plans.mjs").createPlans>} deps.plans
 * @param {(headers: object) => { ok: boolean, caller?: object, reason?: string }} deps.authorize
 * @param {boolean} deps.filing - whether this installation can file a proposal's cards
 * @param {(id: string, identity: string) => Promise<object[] | null>} [deps.reports] - `codeReports`, where the installation reads code
 */
export function createTools({ plans, authorize, filing, reports }) {
  const told = (plan, caller, say) => ok({ say, plan: viewOf(plan, caller.userId, { bodies: [] }) });

  const tools = [
    {
      name: "plan_start",
      description:
        "Start a plan for work the person wants done, in a chat of a project: use it before reading code or asking, whenever the work is more than one answer. The plan keeps what you find, the questions and their answers for days, and goes on by itself in this chat when the person answers, so nothing is lost when they close it. Answers the chat's plan if there is one already.",
      inputSchema: schema({ title: { type: "string", description: "What is being planned, a few words in the person's language." }, goal: { type: "string", description: "What they want, as they said it." } }, ["title"]),
      run: async (args, caller, conversationId) => told(await plans.start(caller, args, conversationId), caller, "Record what you find with plan_note and ask with plan_ask. The skill planning-a-piece-of-work says how to plan: load it if you have not."),
    },
    {
      name: "plan_note",
      description: "Record what you found for the plan, each claim with where it comes from and whether you verified it there. Also marks that you are drawing (stage) or takes back questions you no longer need answered (withdraw).",
      inputSchema: schema({
        plan: PLAN,
        findings: { type: "array", items: schema({ claim: { type: "string" }, sources: { type: "array", items: SOURCE }, verified: { type: "boolean", description: "True only when you read it in the source you name." } }, ["claim"]) },
        stage: { type: "string", enum: ["reading", "drawing"] },
        ...(reports ? { research: { type: "string", description: "The id a repo_research report gave: records its findings with their sources, so do not copy them into findings." } } : {}),
        withdraw: { type: "array", items: { type: "string" }, description: "Ids of open questions, such as q1." },
      }),
      run: async (args, caller, conversationId, identity) => {
        if (!reports || !args.research) return told(await plans.note(caller, args, conversationId), caller, "Recorded.");
        const found = await reports(String(args.research), identity);
        if (!found) return fail("That research report is not kept any more (or is of another project): give its points as findings instead.");
        const findings = [...found, ...(Array.isArray(args.findings) ? args.findings : [])];
        return told(await plans.note(caller, { ...args, findings }, conversationId), caller, `Recorded, ${found.length} from the research.`);
      },
    },
    {
      name: "plan_ask",
      description: `Ask the person what changes the work, at most ${LIMITS.openQuestions} at once, each with your recommendation where it has options. The questions stay until answered, in this chat, in Approvals and on their phone, and a picture to approve is an artifact with questions published from this chat. End your turn after asking: you are started again here with the answers, so never wait or ask again.`,
      inputSchema: schema(
        {
          plan: PLAN,
          questions: {
            type: "array",
            items: schema(
              {
                text: { type: "string" },
                options: { type: "array", items: { type: "string" }, description: `From 2 to ${LIMITS.options} short choices; leave out for an answer in words.` },
                recommended: { type: "string", description: "The option you recommend, as written in options." },
                optional: { type: "boolean", description: "True when you can decide yourself if they skip it." },
              },
              ["text"],
            ),
          },
        },
        ["questions"],
      ),
      run: async (args, caller, conversationId) => told(await plans.ask(caller, args, conversationId), caller, "Asked. End your turn now, saying in one line what you asked and why."),
    },
    {
      name: "plan_status",
      description: "Where the plan stands: stage, what it waits for, findings, questions with their answers and the proposal, its cards without their bodies unless you name them. Outside the plan's chat, lists the plans of this project; to go on with one of the person's here, name it to plan_note.",
      inputSchema: schema({ plan: PLAN, cards: { type: "array", items: { type: "string" }, description: "Ids of the cards whose bodies you need." } }),
      annotations: { readOnlyHint: true },
      run: async (args, caller, conversationId) => ok(await plans.status(caller, args, conversationId)),
    },
    ...(filing
      ? [
          {
            name: "plan_propose",
            description: `Put the plan to the person as a tree of milestones and cards they read, edit and approve: at most ${TREE.cards} cards and ${TREE.milestones} milestones. The first time give beside, project and every card with title, body and kind. To redo a part, give only what changes: a card or milestone by its id with the fields to change, a new id to add, ids in remove to take away; everything else stays. What the person dropped or edited stays theirs. Nothing is written in the tracker until they approve, and the cards take the team and project of the delegated card beside. Write titles and bodies in the language of that card and its board, whatever language the chat is in.`,
            inputSchema: schema({
              plan: PLAN,
              title: { type: "string", description: "What the cards are for." },
              beside: { type: "string", description: "One of the person's delegated cards, like APP-12. Needed the first time." },
              project: schema({ title: { type: "string" }, new: { type: "boolean", description: "True when it does not exist yet." } }, ["title"]),
              milestones: { type: "array", items: schema({ id: { type: "string", description: "Yours and short, like m1." }, title: { type: "string" }, before: { type: "string" } }, ["id"]) },
              cards: { type: "array", items: schema(CARD_PROPERTIES, ["id"]) },
              remove: { type: "array", items: { type: "string" }, description: "Ids of cards or milestones to take away." },
              leftOut: { type: "array", items: { type: "string" }, description: "What is left out of the plan, a short line each. Replaces the list." },
            }),
            run: async (args, caller, conversationId) => {
              const { plan, kept, changed } = await plans.propose(caller, args, conversationId);
              const stayed = kept.length ? ` The person's own changes stayed: ${kept.map(({ id, fields }) => `${id} (${fields.join(", ")})`).join("; ")}.` : "";
              const say = changed
                ? "The person sees the tree and approves it there. Nothing is in the tracker until they do; do not ask them again."
                : "Nothing changed.";
              return told(plan, caller, `${say}${stayed}`);
            },
          },
        ]
      : []),
  ];
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  return {
    definitions: tools.map(({ run: _run, ...definition }) => definition),
    async call(name, args, ctx) {
      const tool = byName.get(name);
      if (!tool) return fail(`unknown tool: ${String(name).slice(0, 64)}`);
      const who = authorize(ctx?.headers ?? {});
      if (!who.ok) return fail(who.reason);
      try {
        return await tool.run(args && typeof args === "object" ? args : {}, who.caller, ctx?.conversationId ?? null, ctx?.headers?.[IDENTITY_HEADER]);
      } catch (error) {
        if (error instanceof PlanError) return fail(error.message);
        return fail("internal error");
      }
    },
  };
}
