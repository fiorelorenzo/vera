// The JSON a model was asked to answer, out of an answer that may wrap it in words or a fence.
function jsonOf(answer) {
  const text = String(answer ?? "");
  const starts = [text.indexOf("{"), text.indexOf("[")].filter((at) => at !== -1);
  if (!starts.length) throw new Error(`the model answered no JSON: ${text.slice(0, 200)}`);
  const start = Math.min(...starts);
  const end = text.lastIndexOf(text[start] === "{" ? "}" : "]");
  return JSON.parse(text.slice(start, end + 1));
}

export const textOf = (content) =>
  content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();

const AGAIN = "Answer now with the JSON asked for and nothing else.";

/**
 * A role's answer as JSON. With `tools`, the model reads with them first (`call` runs one), for at most `steps` calls. An
 * answer that is not the JSON asked for is asked for once more.
 */
export async function askJson(model, role, { system, content, tools, call, steps = 1, maxTokens = 8_000, resultChars = 12_000 }) {
  const messages = [{ role: "user", content }];
  let again = false;
  for (let step = 1; ; step += 1) {
    const answer = await model.complete(role, { system, messages, tools, maxTokens });
    messages.push({ role: "assistant", content: answer.content });
    const uses = answer.content.filter((block) => block.type === "tool_use");
    if (uses.length) {
      const results = [];
      for (const use of uses) {
        const result = await call(use.name, use.input);
        results.push({ type: "tool_result", tool_use_id: use.id, content: result.text.slice(0, resultChars), ...(result.isError ? { is_error: true } : {}) });
      }
      if (step >= steps) results.push({ type: "text", text: AGAIN });
      messages.push({ role: "user", content: results });
      if (step > steps) throw new Error(`the ${role} did not answer within ${steps} steps`);
      continue;
    }
    try {
      return jsonOf(textOf(answer.content));
    } catch (error) {
      if (again) throw error;
      again = true;
      messages.push({ role: "user", content: AGAIN });
    }
  }
}
