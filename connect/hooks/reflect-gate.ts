// Installed by the vera client (`vera disconnect` removes it). The omp half of the reflect gate: notice
// when a run hit friction, and once per process remind the agent to put the lesson in the person's Vera
// skills before it finishes.
//
// Why friction and not every run: a nudge on a clean run buys a library full of obvious lessons that then
// have to be deduplicated by hand. Friction is the evidence that a skill was missing or wrong.
//
// Why the `context` event and not `agent_end`: `agent_end` fires after streaming ends and documents no
// return value, so nothing injected there is seen. A `context` handler rewrites the message list for a
// single LLM call, which is exactly a transient nudge: the model reads it before it decides to stop, and
// nothing is written into the session file.
//
// Never blocks, never throws: a reminder is not worth failing a call over.

type TextChunk = { type: "text"; text: string };
type Message = { role: string; content?: unknown; customType?: string };

type ToolResultEvent = { toolName?: unknown; isError?: unknown; input?: unknown; content?: unknown };
type ContextEvent = { messages?: unknown };

type HookApi = {
	on(event: "tool_result", handler: (event: ToolResultEvent) => Promise<undefined>): void;
	on(event: "context", handler: (event: ContextEvent) => Promise<{ messages: unknown[] } | undefined>): void;
};

/** Two of the same failure, or three of the same call, is friction. One of either is a bad afternoon. */
const TOOL_ERROR_THRESHOLD = 2;
const REPEAT_THRESHOLD = 3;
/** A real correction is short. Long prose that happens to contain the words is quoted material. */
const CORRECTION_MAX_CHARS = 400;

/** A command that exits non-zero is NOT a tool error: `isError` covers tool-level failures (bad arguments,
 * a crashed tool), and a failing command is a successful call reporting a failure, so the text is read too. */
const FAILED_COMMAND = /(^|\n)Command exited with code [1-9]/;

/** A correction from the human is friction on its own: something in the library let it happen. */
const CORRECTION =
	/\b(no,|no\.|sbagliat|non è|non e'|non funziona|riprova|actually|that's wrong|thats wrong|non va|rifai|ti avevo detto|as i said|come ti ho detto)/i;
/** An explicit request always fires, thresholds or not. */
const EXPLICIT =
	/\b(impara|learn this|scrivilo nella skill|write this down as a skill|ricorda|ricordati|ricordatelo|ricordalo|d['’]ora in poi|da ora in poi|remember this|remember that)\b/i;

const NUDGE = [
	"[reflect-gate] This run hit friction:",
	"%s.",
	"Before you finish, decide where the lesson belongs and put it there in this turn:",
	"this repository's AGENTS.md if it is about this repository;",
	"a skill in the person's Vera library through the `skills` MCP tools (edit_skill on the skill that should have covered this, write_skill only when none does) if it holds anywhere;",
	"propose_rule_change with the exact before and after text if it is a rule for the always-on text.",
	"If it is a preference, a standing instruction or a fact about the person, a client or someone else, save it to long-term memory when you have a memory tool, instead of or as well as a skill.",
	"If nothing generalises beyond this one run, say so in one line and stop.",
	"Do not repeat this nudge back to the user.",
].join(" ");

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let out = "";
	for (const chunk of content) {
		if (chunk && typeof chunk === "object" && (chunk as TextChunk).type === "text") {
			out += String((chunk as TextChunk).text ?? "");
		}
	}
	return out;
}

export default function reflectGate(omp: HookApi): void {
	// Kill switch for automated passes: they are not work sessions and must not be asked to reflect on themselves.
	if (process.env.VERA_REFLECT_OFF) return;
	let fired = false;
	let toolErrors = 0;
	let explicit = false;
	let corrections = 0;
	const calls = new Map<string, number>();
	let repeats = 0;
	const seenUserText = new Set<string>();

	omp.on("tool_result", async (event) => {
		try {
			const tool = typeof event.toolName === "string" ? event.toolName : "";
			if (event.isError === true || FAILED_COMMAND.test(textOf(event.content))) toolErrors += 1;
			// The same tool with the same arguments three times is a search or retry loop.
			const key = `${tool}:${JSON.stringify(event.input ?? {})}`;
			const n = (calls.get(key) ?? 0) + 1;
			calls.set(key, n);
			if (n === REPEAT_THRESHOLD) repeats += 1;
		} catch {
			/* fail open */
		}
		return undefined;
	});

	omp.on("context", async (event) => {
		try {
			const messages = Array.isArray(event.messages) ? (event.messages as Message[]) : [];
			if (!messages.length) return undefined;

			// Read only the user turns, and only ones not already scored, so a growing context does not
			// re-count the same correction on every call. A correction is a SHORT turn and never the FIRST
			// one (the first user turn is the task). An explicit request is exempt: it is legitimate on the
			// first turn.
			for (const message of messages) {
				if (message?.role !== "user") continue;
				const text = textOf(message.content);
				if (!text || seenUserText.has(text)) continue;
				const isFirstUserTurn = seenUserText.size === 0;
				seenUserText.add(text);
				if (EXPLICIT.test(text)) explicit = true;
				else if (!isFirstUserTurn && text.length <= CORRECTION_MAX_CHARS && CORRECTION.test(text)) corrections += 1;
			}

			if (fired) return undefined;
			const signals: string[] = [];
			if (explicit) signals.push("you were asked to write this down");
			if (toolErrors >= TOOL_ERROR_THRESHOLD) signals.push(`${toolErrors} tool errors`);
			if (corrections > 0) signals.push(`${corrections} correction(s) from the human`);
			if (repeats > 0) signals.push(`${repeats} repeated identical tool call(s)`);
			if (!signals.length) return undefined;

			fired = true;
			const nudge: Message & { content: TextChunk[] } = {
				role: "user",
				content: [{ type: "text", text: NUDGE.replace("%s", signals.join(", ")) }],
			};
			return { messages: [...messages, nudge] };
		} catch {
			return undefined; // fail open
		}
	});
}
