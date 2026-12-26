// One case played: the first message to the model with the product's tools and skill, its tool calls run, the questions it
// asks answered by a scripted person from the case's facts, the later messages sent when it has nothing left open. What comes
// out is what it would put to the person; nothing is filed anywhere.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositoriesOf } from "./case.mjs";
import { createEnv } from "./env.mjs";
import { askJson, textOf } from "./json.mjs";
import { ReplayBudgetError } from "./model.mjs";

const RUN_LIMITS = Object.freeze({ turns: 20, steps: 60, maxTokens: 16_000, resultChars: 40_000 });

/** What the head tells a voice about where it is, and nothing about how to plan: that is the skill's. */
function systemPrompt(spec) {
  return [
    "You are Vera, the person's assistant, in a chat.",
    `Today is ${spec.at.slice(0, 10)}.`,
    `This chat is in the project "${spec.project.name}", which links ${spec.repositories.length ? `${spec.repositories.map((each) => each.name).join(" and ")} (read only, through the repo_ tools)` : "no repository"} and its tracker board (plan_board).`,
    "Reply in the language the person writes in. Every tool you are given is loaded: there is no tool_search.",
  ].join("\n");
}

const OWNER_SYSTEM = `You stand in for the person who asked, answering their assistant. You know only the numbered facts below: what the person said at the time when asked.
A fact covers a question when it says what the person wants about the thing asked, whatever words or options the question uses. A question that names no subject of its own ("anything else?", "what else bothers you?") is covered by no fact. Read every fact against every question first. When one covers it, answer in the person's language with what the fact says, naming the option that says the same or saying that none does, and give its id: never pick an option the fact contradicts. When no fact covers it, say you have no preference and to do what is recommended, with "fact": null. Never add a requirement and never volunteer a fact nobody asked about.
You are given the questions put to you as records (answer each by its id) and the assistant's last message. In that message, find the other questions that ask you for information or for a decision that changes the plan. An invitation to approve, file, edit or look at the proposal is not a question: leave it out.
Answer with JSON only: {"records":[{"id":"q1","answer":"...","fact":"f1"}],"message":[{"question":"...","answer":"...","fact":null}]}. "fact" is the id of the fact the answer comes from, or null.`;

/**
 * @param {object} deps
 * @param {ReturnType<import("./case.mjs").loadCase>} deps.spec
 * @param {ReturnType<import("./model.mjs").createModel>} deps.model
 * @param {(event: object) => void} [deps.log] each message, call and answer as it happens.
 */
export async function runReplay({ spec, model, limits: given, log = () => {} }) {
  const limits = { ...RUN_LIMITS, ...given };
  const tmp = mkdtempSync(join(tmpdir(), "plan-replay-"));
  const started = Date.now();
  // The plan's clock runs from the case's day, so that the board's window and the plan's dates are those of the day.
  const now = () => Date.parse(spec.at) + (Date.now() - started);
  try {
    const repositories = repositoriesOf(spec, tmp);
    const env = createEnv({ spec, repositories, model, tmp, now });
    const system = systemPrompt(spec);
    const messages = [];
    const turns = [];
    const questions = [];
    const calls = {};
    const failed = [];
    let stopped = "done";
    let failure = null;

    const say = (content) => {
      messages.push({ role: "user", content });
      log({ type: "user", content });
    };

    /** The model and its tools until it answers in words. */
    async function turn() {
      const said = [];
      for (let step = 0; step < limits.steps; step += 1) {
        const answer = await model.complete("planner", { system, messages, tools: env.tools, maxTokens: limits.maxTokens });
        messages.push({ role: "assistant", content: answer.content });
        log({ type: "assistant", content: answer.content, stopReason: answer.stopReason, usage: answer.usage });
        const words = textOf(answer.content);
        if (words) said.push(words);
        const uses = answer.content.filter((block) => block.type === "tool_use");
        if (!uses.length) return { text: said.join("\n\n"), last: words };
        const results = [];
        for (const use of uses) {
          calls[use.name] = (calls[use.name] ?? 0) + 1;
          const result = await env.call(use.name, use.input);
          const whole = result.text.length > limits.resultChars ? `${result.text.slice(0, limits.resultChars)}\n[cut]` : result.text;
          if (result.isError) failed.push({ tool: use.name, said: whole.slice(0, 400) });
          results.push({ type: "tool_result", tool_use_id: use.id, content: whole, ...(result.isError ? { is_error: true } : {}) });
        }
        messages.push({ role: "user", content: results });
        log({ type: "results", content: results });
      }
      stopped = "steps";
      return { text: said.join("\n\n"), last: said.at(-1) ?? "" };
    }

    /** The scripted person: the plan's open questions and those in the last message, answered from the facts. */
    async function owner(open, last) {
      if (!open.length && !last.includes("?")) return { records: [], message: [] };
      const facts = spec.facts.map((fact) => `${fact.id}: ${fact.text}`).join("\n") || "(none)";
      const asked = JSON.stringify(open.map(({ id, text, options, recommended, optional }) => ({ id, text, options, recommended, optional })));
      const read = await askJson(model, "owner", {
        system: `${OWNER_SYSTEM}\n\nFacts:\n${facts}`,
        content: `Records:\n${asked}\n\nThe assistant's last message:\n${last || "(nothing)"}`,
        maxTokens: 2_000,
      });
      return { records: read.records ?? [], message: read.message ?? [] };
    }

    const later = [...spec.messages.later];
    say(spec.messages.first);
    try {
      for (let number = 1; ; number += 1) {
        const { text, last } = await turn();
        turns.push({ text });
        if (stopped !== "done") break;
        const open = await env.openQuestions();
        const replies = await owner(open, last);
        for (const question of open) {
          const reply = replies.records.find((each) => each.id === question.id);
          const fact = reply?.fact ?? null;
          // What may be skipped and the person said nothing about is skipped, as they would.
          const skip = question.optional && !fact;
          const answer = String(reply?.answer || question.recommended || "I have no preference: do what you recommend.").slice(0, 500);
          await env.answer(question.id, { answer, skip });
          questions.push({ turn: number, channel: "plan", text: question.text, options: question.options, ...(question.recommended ? { recommended: question.recommended } : {}), ...(skip ? { skipped: true } : { answer }), fact });
        }
        for (const reply of replies.message) questions.push({ turn: number, channel: "chat", text: String(reply.question), answer: String(reply.answer), fact: reply.fact ?? null });
        if (number >= limits.turns) {
          if (open.length || replies.message.length || later.length) stopped = "turns";
          break;
        }
        const inChat = replies.message.map((reply) => `${reply.question}\n${reply.answer}`).join("\n\n");
        const resumed = open.length ? await env.goOn() : null;
        const next = [resumed, inChat].filter(Boolean).join("\n\n") || later.shift();
        if (!next) break;
        say(next);
      }
    } catch (error) {
      // What was planned and spent until here is kept, whatever stopped it.
      stopped = error instanceof ReplayBudgetError ? "budget" : "error";
      failure = error.message.slice(0, 600);
      log({ type: "stopped", reason: failure });
    }

    const plan = await env.plan();
    return {
      case: spec.id,
      commits: Object.fromEntries(repositories.map((each) => [each.name, each.commit])),
      models: model.models,
      startedAt: new Date(started).toISOString(),
      ms: Date.now() - started,
      stopped,
      ...(failure ? { error: failure } : {}),
      unsent: later.length,
      turns,
      questions,
      plan: plan && {
        stage: plan.stage,
        findings: plan.findings,
        proposal: plan.proposal && {
          title: plan.proposal.title,
          project: plan.proposal.project,
          milestones: plan.proposal.milestones,
          cards: plan.proposal.cards,
          leftOut: plan.proposal.leftOut,
        },
      },
      direct: env.direct,
      toolCalls: calls,
      failedCalls: failed,
      usage: model.usage,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
