// Installed by the vera client (`vera disconnect` removes it). The UI render reminder: appends it to the tool result the model reads.
// Fires once per process, on the first write/edit of a UI file. Never blocks, never throws:
// a reminder is not worth failing a tool call over.

type TextChunk = { type: "text"; text: string };

/** The subset of omp's `tool_result` event this hook reads. */
type ToolResultEvent = {
	toolName?: unknown;
	isError?: unknown;
	input?: unknown;
	content?: unknown;
};

type HookResult = { content: unknown[] } | undefined;

/** The subset of omp's HookAPI this hook uses. */
type HookApi = {
	on(event: "tool_result", handler: (event: ToolResultEvent) => Promise<HookResult>): void;
};

const UI_FILE = /\.(svelte|tsx|jsx|vue|astro|css|scss|pcss)$/i;

// Leading blank line on purpose: the chunk is concatenated onto the tool result with no separator.
const REMINDER = [
	"\n\nUI file touched (%s). A UI change ends with a render you have looked at, not with a description:",
	"render the page at phone, tablet and desktop widths in every theme the app has, check it for accessibility,",
	"and attach the screenshots before any claim that this works.",
].join(" ");

function readString(source: unknown, key: string): string | undefined {
	if (typeof source !== "object" || source === null || !(key in source)) return undefined;
	const value = (source as Record<string, unknown>)[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** `write` carries the path directly; `edit` carries it inside the patch's [path#TAG] headers. */
function pathsFrom(input: unknown): string[] {
	const direct = readString(input, "path") ?? readString(input, "file_path");
	if (direct) return [direct];
	const patch = readString(input, "input");
	if (!patch) return [];
	const found: string[] = [];
	for (const match of patch.matchAll(/^\[([^\]\n#]+)#[0-9A-Fa-f]{4}\]/gm)) found.push(match[1]);
	return found;
}

export default function (pi: HookApi): void {
	let fired = false;
	pi.on("tool_result", async (event) => {
		try {
			if (fired || event.isError === true) return undefined;
			const tool = typeof event.toolName === "string" ? event.toolName.toLowerCase() : "";
			if (tool !== "write" && tool !== "edit") return undefined;
			const hit = pathsFrom(event.input).find((candidate) => UI_FILE.test(candidate));
			if (!hit) return undefined;
			fired = true;
			const chunk: TextChunk = { type: "text", text: REMINDER.replace("%s", hit) };
			const existing = Array.isArray(event.content) ? event.content : [];
			return { content: [...existing, chunk] };
		} catch {
			return undefined; // fail open
		}
	});
}
