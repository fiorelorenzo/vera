// The memory model as a provider that refuses a forced tool sees it: the real memory client (`memory-model.mjs`) on a model that refuses one, in front of a double
// that answers 400 to a forced `tool_choice`, the way Anthropic documents it, and otherwise calls the tool the last user turn asks for. Not a test file itself.
import { memoryModel } from "./memory-model.mjs";

const TENANT = { id: "t", models: { providers: [{ id: "p", label: "P", kind: "anthropic", models: [{ id: "claude-sonnet-5-6", label: "S" }] }], routing: { memoryAgent: "p/claude-sonnet-5-6" } }, credentials: { ANTHROPIC_API_KEY: "a.secret" } };

/** `callModel` for a job, answered by `answer`, a job's own model double: it is handed the request with `toolChoice` set to the tool that was asked for. */
export function refusingForcedTools(answer) {
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    const refuse = (message) => new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }), { status: 400 });
    if (body.tool_choice && body.tool_choice.type !== "auto" && body.tool_choice.type !== "none") return refuse("tool_choice forces tool use, which is not supported for this model");
    const asked = body.messages.at(-1).content.at(-1).text;
    const name = body.tools.find((tool) => asked.includes(`"${tool.name}" tool`))?.name;
    if (!name) return refuse("the double was asked for no tool");
    const [first, ...rest] = body.messages;
    // The job's own double reads the text it sent, without the line the client added.
    const messages = rest.length === 0 ? [{ ...first, content: first.content.slice(0, -1).map((block) => block.text).join("\n") }] : body.messages;
    const reply = await answer({ system: body.system, messages, tools: body.tools, toolChoice: name });
    return new Response(JSON.stringify({ content: reply.content, stop_reason: reply.stopReason, usage: {} }), { status: 200 });
  };
  const model = memoryModel(TENANT, { readCredential: () => "sk-ant-x", fetchImpl });
  return model.call;
}
