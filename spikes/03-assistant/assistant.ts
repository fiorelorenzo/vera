/**
 * Loaded in every session of an assistant and in its helpers. omp's texts are written for a coder: this puts ours in
 * their place, and adds the tools of the person's services, which run on our side and never on omp's.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { serializeConversation } from "@oh-my-pi/pi-agent-core/compaction";
import { complete } from "@oh-my-pi/pi-ai";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent";

export type Profile = {
	instructions: string;
	helper: string;
	summary: string;
	/** How omp's tool for helpers is described to the assistant. */
	task: string;
	/** Date, time and place as the person lives them. omp writes the computer's date and a folder instead. */
	now: string;
	tools: { name: string; description: string; parameters: object }[];
	/** omp's own tools the assistant may use. Everything else is refused, whoever asks. */
	own: string[];
	/** What a helper may use: only tools that look, never the ones that change something. */
	helperTools: string[];
	url: string;
	record?: string;
	/** For comparison: omp's own words, with the same tools. */
	plain?: boolean;
};
type Compact = {
	preparation: { messagesToSummarize: any[]; turnPrefixMessages: any[]; previousSummary?: string; firstKeptEntryId: string; tokensBefore: number };
	signal: AbortSignal;
};
type Host = {
	on(event: "before_agent_start", handler: (event: { systemPrompt: string[] }) => Promise<{ systemPrompt: string[] }>): void;
	on(event: "session_before_compact", handler: (event: Compact, ctx: any) => Promise<{ compaction: object }>): void;
	on(event: "before_provider_request", handler: (event: { payload: unknown }) => unknown): void;
	on(event: "tool_call", handler: (event: { toolName: string }) => { block: true; reason: string } | undefined): void;
	registerTool(tool: object): void;
	setActiveTools(names: string[]): Promise<void>;
};

export default function assistant(omp: Host) {
	const profile = JSON.parse(readFileSync(process.env.ASSISTANT_PROFILE!, "utf8")) as Profile;
	let allowed = new Set([...profile.own, ...profile.tools.map(t => t.name)]);
	for (const tool of profile.tools)
		omp.registerTool({
			...tool,
			label: tool.name,
			loadMode: "essential",
			approval: "read",
			async execute(id: string, args: object, signal?: AbortSignal) {
				const answer = await fetch(profile.url, { method: "POST", body: JSON.stringify({ id, tool: tool.name, args }), signal });
				return { content: [{ type: "text", text: await answer.text() }], isError: !answer.ok };
			},
		});
	omp.on("tool_call", event => (allowed.has(event.toolName) ? undefined : { block: true, reason: "This tool does not exist here." }));

	if (profile.plain) {
		omp.on("before_provider_request", event => void appendFileSync(profile.record!, `${JSON.stringify(event.payload)}\n`));
		return;
	}
	// omp gives a helper its own prompt, and every tool of an extension whatever its list says. Each helper loads this file anew.
	omp.on("before_agent_start", async event => {
		if (!event.systemPrompt.some(part => part.includes("assigned to you by the main agent"))) return { systemPrompt: [profile.instructions] };
		allowed = new Set(profile.helperTools);
		await omp.setActiveTools(profile.helperTools);
		return { systemPrompt: [profile.helper] };
	});
	// omp's own summary asks for file paths and the state of the repository, and no setting changes all of it.
	omp.on("session_before_compact", async ({ preparation: p, signal }, ctx) => {
		const said = serializeConversation(convertToLlm([...p.messagesToSummarize, ...p.turnPrefixMessages]));
		const before = p.previousSummary ? `<earlier>\n${p.previousSummary}\n</earlier>\n` : "";
		const messages = [{ role: "user" as const, content: `${before}<conversation>\n${said}\n</conversation>`, timestamp: Date.now() }];
		if (profile.record) appendFileSync(profile.record, `${JSON.stringify({ system: profile.summary, messages })}\n`);
		const answer = await complete(ctx.model, { systemPrompt: [profile.summary], messages }, { apiKey: await ctx.modelRegistry.getApiKey(ctx.model), maxTokens: 4000, signal });
		const summary = answer.content.map(c => (c.type === "text" ? c.text : "")).join("").trim();
		if (!summary) throw new Error("empty summary");
		return { compaction: { summary, firstKeptEntryId: p.firstKeptEntryId, tokensBefore: p.tokensBefore } };
	});
	// The last word before a request leaves: omp adds these after every other hook.
	const reminder = /^<system-reminder>\nToday: [^\n]*\n<\/system-reminder>\s*$/;
	const carried = "Prior model work/tool state available.\nMUST build on prior work; NEVER duplicate prior work.\n";
	const walk = (value: unknown): unknown =>
		typeof value === "string"
			? reminder.test(value)
				? profile.now
				: value.replace(carried, "The conversation so far, in short.\n")
			: Array.isArray(value)
				? value.map(walk)
				: value && typeof value === "object"
					? Object.fromEntries(
							Object.entries(value).map(([k, v]) => [k, k === "description" && (value as { name?: string }).name === "task" ? profile.task : walk(v)]),
						)
					: value;
	omp.on("before_provider_request", event => {
		const payload = walk(event.payload);
		if (profile.record) appendFileSync(profile.record, `${JSON.stringify(payload)}\n`);
		return payload;
	});
}
