/** Loaded in each omp session: our instructions, only the tools of the way being tried, and nothing else allowed. */
import { readFileSync } from "node:fs";

export type Way = { instructions: string; tools: { name: string; description: string; parameters: object }[]; own: string[]; url: string };

export default function tools(omp: any) {
	const way = JSON.parse(readFileSync(process.env.BROWSER_WAY!, "utf8")) as Way;
	const allowed = new Set([...way.own, ...way.tools.map(t => t.name)]);
	for (const tool of way.tools)
		omp.registerTool({
			...tool,
			label: tool.name,
			loadMode: "essential",
			approval: "read",
			async execute(_id: string, args: object, signal?: AbortSignal) {
				const answer = await fetch(way.url, { method: "POST", body: JSON.stringify({ tool: tool.name, args }), signal });
				return { content: await answer.json(), isError: !answer.ok };
			},
		});
	omp.on("tool_call", (event: { toolName: string }) => (allowed.has(event.toolName) ? undefined : { block: true, reason: "This tool does not exist here." }));
	omp.on("before_agent_start", async () => ({ systemPrompt: [way.instructions] }));
}
