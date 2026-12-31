/**
 * A scripted model, so the checks cost nothing and give the same result every time.
 *
 * It follows the last message that holds a script: one step for each line that starts with `@@`.
 * `@@tool {json}` calls a tool, `@@say text` ends the turn. A message without a script gets "ok".
 * It writes `<agentDir>/models.yml`, and every text it was given to `asked.jsonl`, prints READY and serves until stdin closes.
 */
import { appendFile } from "node:fs/promises";

const dir = process.argv[2];
if (!dir) throw new Error("usage: model.ts <agentDir>");
type Message = { role: string; content?: unknown; tool_calls?: unknown[] };
const text = (content: unknown): string =>
	typeof content === "string" ? content : Array.isArray(content) ? content.map(part => part?.text ?? "").join("\n") : "";

let serial = 0;
function reply(messages: Message[]) {
	const at = messages.findLastIndex(m => m.role !== "assistant" && m.role !== "tool" && /^@@/m.test(text(m.content)));
	// A request for a summary quotes old scripts, it does not run them.
	if (at < 0 || text(messages[at].content).includes("</conversation>")) return { say: "ok" };
	const steps = text(messages[at].content).split("\n").filter(line => line.startsWith("@@"));
	const done = messages.slice(at + 1).filter(m => m.role === "assistant" && m.tool_calls?.length).length;
	const step = steps[done];
	if (!step) return { say: "ok" };
	const [, name, rest = ""] = /^@@(\S+)\s*(.*)$/.exec(step)!;
	return name === "say" ? { say: rest } : { tool: name, args: rest || "{}" };
}

const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname.endsWith("/models")) return Response.json({ object: "list", data: [{ id: "scripted", object: "model" }] });
		if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
		const body = (await request.json()) as { messages: Message[] };
		const next = reply(body.messages);
		await appendFile(`${dir}/asked.jsonl`, body.messages.map(m => `${JSON.stringify(text(m.content))}\n`).join(""));
		const base = { id: "chatcmpl", object: "chat.completion.chunk", created: 0, model: "scripted" };
		const delta =
			"say" in next
				? { role: "assistant", content: next.say }
				: { role: "assistant", tool_calls: [{ index: 0, id: `call_${++serial}`, type: "function", function: { name: next.tool, arguments: next.args } }] };
		const chunks = [
			{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
			{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "say" in next ? "stop" : "tool_calls" }] },
			{ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
		];
		return new Response(`${chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, {
			headers: { "content-type": "text/event-stream" },
		});
	},
});
await Bun.write(
	`${dir}/models.yml`,
	`providers:\n  spike:\n    baseUrl: http://127.0.0.1:${server.port}/v1\n    auth: none\n    api: openai-completions\n    models:\n      - id: scripted\n        name: Scripted\n        reasoning: false\n`,
);
console.log("READY");
for await (const _ of Bun.stdin.stream());
server.stop(true);
