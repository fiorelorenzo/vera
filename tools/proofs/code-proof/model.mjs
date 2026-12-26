// What the model of the code proof says, as a function of the request: the model double of the deterministic evals (aimock, docs/develop/evals-model-double.md) answers every
// call with it. Which card's script applies is the marker in the card's description, which the run's brief carries; where the script stands is read off
// the conversation itself (the results of the tool calls it made, and what the runner told a session it resumed), so a session started again goes on.
import { randomBytes } from "node:crypto";

const text = (content) => (typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join(""));

/** A tool call by the name this request offers it under, with every parameter it requires filled. */
function call(request, step, name, args) {
  const tool = (request.tools ?? []).map((t) => t.function).find((f) => f.name === name || f.name.endsWith(`_${name}`));
  if (!tool) return { content: `The run offers no tool ${name}.` };
  const filled = { ...args };
  for (const key of tool.parameters?.required ?? []) if (filled[key] === undefined) filled[key] = `proof: ${step}`;
  return { toolCalls: [{ id: `p_${step}_${randomBytes(4).toString("hex")}`, name: tool.name, arguments: JSON.stringify(filled) }] };
}

export function createModelScript({ retryAfterSeconds }) {
  /** What each call asked and was answered, for the story to read. */
  const calls = [];
  const limited = new Set();

  function respond(request) {
    const messages = request.messages ?? [];
    const users = messages.filter((m) => m.role === "user").map((m) => text(m.content));
    const brief = users.find((t) => t.includes("[[proof:")) ?? "";
    const scenario = /\[\[proof:(\w+)\]\]/.exec(brief)?.[1];
    const card = /You are working on the card ([A-Z]+-\d+)/.exec(brief)?.[1];
    const branch = /on the branch `([^`]+)`/.exec(brief)?.[1];
    const results = new Map();
    for (const message of messages) {
      const step = /^p_([a-z0-9]+)_/.exec(message.tool_call_id ?? "")?.[1];
      if (message.role === "tool" && step) results.set(step, text(message.content));
    }
    const note = { scenario, card, at: Date.now(), results: Object.fromEntries([...results].map(([step, result]) => [step, result.slice(0, 600)])), users: users.length, system: text(messages.find((m) => m.role === "system")?.content).length };
    calls.push(note);
    const say = (answer) => {
      note.said = answer.error ? `status ${answer.status}` : (answer.toolCalls?.[0]?.id.split("_")[1] ?? "text");
      // A usage as a provider states one: what a run costs is what its calls said they used.
      return answer.error ? answer : { ...answer, usage: { input_tokens: 1200, output_tokens: 80 } };
    };
    if (!scenario || !card) return say({ content: "OK." });

    const tool = (step, name, args) => say(call(request, step, name, args));
    const bash = (step, command) => tool(step, "bash", { command });
    const work = (step, line) => bash(step, `mkdir -p cards && echo '${line}' >> cards/${card}.txt && git add -A && git commit -qm 'feat: ${card}' && git push -q origin ${branch} 2>&1 && git log --oneline -1`);
    const pull = () =>
      bash("pull", `vera-lease env --as GH_TOKEN git-push -- sh -c 'curl -sS -X POST -H "authorization: Bearer $GH_TOKEN" -H "content-type: application/json" https://api.github.com/repos/example/app/pulls -d "{\\"title\\":\\"${card}\\",\\"head\\":\\"${branch}\\",\\"base\\":\\"main\\"}"' 2>&1`);
    const handoff = (step = "handoff", turns = 4) => {
      if (results.get(step)?.includes("Handed off")) return say({ content: "Done." });
      if (note.users > turns) return say({ content: "The handoff keeps being refused." });
      return tool(step, "handoff_ready", { summary: `Added cards/${card}.txt.`, validation: ["sh check.sh passes"] });
    };
    const finding = (step, kind, title, severity) =>
      tool(step, "report_finding", { kind, title, severity, basis: "ran", observed: `Seen beside ${card}.`, needed: "It should not happen.", doneWhen: "It does not happen.", evidence: ["README.md"] });
    const restarted = users.some((t) => t.includes("Your process was restarted"));

    if (scenario === "rounds") {
      // What a round says is in a message of the session, or in the brief of a session started again.
      const told = users.filter((t) => t.includes("What happened since your handoff"));
      note.told = told.join("\n").slice(0, 2000);
      if (told.some((t) => t.includes("asks for changes"))) {
        if (!results.has("review")) return work("review", "three");
        return handoff("handoff3", 9);
      }
      if (told.length) {
        if (!results.has("fix")) return work("fix", "two");
        return handoff("handoff2", 7);
      }
      if (!results.has("work")) return work("work", "one");
      if (!results.has("pull")) return pull();
      return handoff();
    }
    if (scenario === "rework") {
      // Started over, the run is told so by its brief; the first one waits to be moved.
      const again = brief.includes("The card is started over");
      if (!results.has("work")) return work("work", again ? "again" : "wrong");
      if (!results.has("pull")) return pull();
      if (!again) return bash("sleep", "sleep 600");
      return handoff();
    }
    if (scenario === "happy") {
      if (!results.has("work")) return work("work", "hello");
      if (!results.has("pull")) return pull();
      if (!results.has("bug")) return finding("bug", "bug", "The readme names a script that does not exist", "high");
      if (!results.has("feature")) return finding("feature", "feature", "Offer the greeting in two languages", "low");
      if (!results.has("twin")) return finding("twin", "bug", "The greeting loses its last letter", "high");
      return handoff();
    }
    if (scenario === "ask") {
      const answer = users.map((t) => /Answer: (\w+)/.exec(t)?.[1]).find(Boolean);
      if (!results.has("ask")) return tool("ask", "ask_owner", { question: "Which greeting should the card add?", options: ["hello", "ciao"], context: "The card does not say." });
      if (!answer) return say({ content: "I asked the owner and I am ending my turn." });
      if (!results.has("work")) return work("work", answer);
      if (!results.has("pull")) return pull();
      return handoff();
    }
    if (scenario === "kill") {
      if (!results.has("work")) return work("work", "once");
      // Held here until the proof kills the runner: a session started again is not told to sleep twice.
      if (!restarted) return bash("sleep", "sleep 600");
      if (!results.has("pull")) return pull();
      return handoff();
    }
    if (scenario === "stop") {
      if (!results.has("work")) return work("work", "to be stopped");
      if (!restarted) return bash("sleep", "sleep 600");
      return bash("again", "sleep 600");
    }
    // Held until stopped: a card that keeps its machine busy.
    if (scenario === "hold") return results.has("work") ? bash("sleep", "sleep 900") : work("work", "a page");
    // Held on the machine that starts it, finished by the one that takes it over from the pushed branch.
    if (scenario === "takeover") {
      if (!brief.includes("An earlier run worked on this card")) return results.has("work") ? bash("sleep", "sleep 900") : work("work", "once");
      if (!results.has("look")) return bash("look", `cat cards/${card}.txt && git log --oneline -3`);
      if (!results.has("pull")) return pull();
      return handoff();
    }
    if (scenario === "limit") {
      if (!limited.has(card)) {
        limited.add(card);
        return say({ error: { message: "This account has reached its usage limit.", type: "rate_limit_error" }, status: 429, retryAfter: retryAfterSeconds });
      }
      if (!results.has("work")) return work("work", "after the reset");
      if (!results.has("pull")) return pull();
      return handoff();
    }
    return say({ content: "OK." });
  }

  return { calls, respond };
}
