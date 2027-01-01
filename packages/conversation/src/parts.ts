/* The input of a call, read for showing it by its parts. Read by hand and not with `JSON.parse`, which would drop one
   of two fields of the same name and round a long number: nothing of what a yes covers may be left out or changed. */

export type Part =
	| { kind: "text"; text: string }
	/** A number, `true`, `false` or `null`, as written. */
	| { kind: "word"; text: string }
	| { kind: "list"; of: Part[] }
	| { kind: "fields"; of: [string, Part][] };

/* Controls other than the new line and the tab, and the characters that hide text or change its order, as the computer
   writes them out. Reading a text of JSON brings them back, so they are written out again. */
const HIDDEN = new RegExp(
	[
		"[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u00ad\\u0600-\\u0605\\u061c\\u06dd\\u070f\\u0890\\u0891\\u08e2",
		"\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff\\ufff9-\\ufffb\\u{110bd}\\u{110cd}",
		"\\u{13430}-\\u{1343f}\\u{1bca0}-\\u{1bca3}\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e007f}]",
	].join(""),
	"gu",
);

export const visible = (text: string): string =>
	text.replace(HIDDEN, (hidden) =>
		Array.from({ length: hidden.length }, (_, at) => `\\u${hidden.charCodeAt(at).toString(16).padStart(4, "0")}`).join(
			"",
		),
	);

// biome-ignore lint/suspicious/noControlCharactersInRegex: JSON allows none in a text
const TOKEN = /\s*(?:("(?:[^"\\\u0000-\u001f]|\\.)*")|([{}[\]:,])|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null))/y;

/** The parts of a text of JSON, nothing when it is not a whole one, as when it was shortened. */
export function parts(json: string): Part | undefined {
	let at = 0;
	const token = () => {
		TOKEN.lastIndex = at;
		const found = TOKEN.exec(json);
		if (found) at = TOKEN.lastIndex;
		return found;
	};
	const text = (quoted: string) => visible(JSON.parse(quoted) as string);
	const value = (first = token(), depth = 0): Part | undefined => {
		if (!first || depth > 40) return;
		const [, quoted, mark, word] = first;
		if (quoted !== undefined) return { kind: "text", text: text(quoted) };
		if (word !== undefined) return { kind: "word", text: word };
		if (mark === "[") {
			const of: Part[] = [];
			let next = token();
			while (next && next[2] !== "]") {
				const one = value(next, depth + 1);
				if (!one) return;
				of.push(one);
				next = token();
				if (next?.[2] === ",") next = token();
				else if (next?.[2] !== "]") return;
			}
			return next ? { kind: "list", of } : undefined;
		}
		if (mark !== "{") return;
		const of: [string, Part][] = [];
		let next = token();
		while (next && next[2] !== "}") {
			if (next[1] === undefined || token()?.[2] !== ":") return;
			const one = value(token(), depth + 1);
			if (!one) return;
			of.push([text(next[1]), one]);
			next = token();
			if (next?.[2] === ",") next = token();
			else if (next?.[2] !== "}") return;
		}
		return next ? { kind: "fields", of } : undefined;
	};
	try {
		const whole = value();
		return whole && json.slice(at).trim() === "" ? whole : undefined;
	} catch {
		// A text with an escape JSON does not have.
		return;
	}
}

export type Change = {
	op: "open" | "find" | "rep" | "repn" | "before" | "after" | "other";
	head: string;
	body: string;
};

/** An edit as the agent's program writes one: which file, what goes and what comes. Nothing when it is not that. */
export function patch(text: string): Change[] | undefined {
	if (!text.startsWith("@@:")) return;
	const changes: Change[] = [];
	const lines = text.split("\n");
	// The last new line ends the text, it is not a line of the file.
	if (lines.at(-1) === "") lines.pop();
	let body: string[] = [];
	const close = () => {
		const last = changes.at(-1);
		if (last) last.body = body.join("\n");
		body = [];
	};
	for (const line of lines) {
		const header = /^@@:(\w+)(?: (.*))?$/.exec(line);
		if (!header) {
			body.push(line);
			continue;
		}
		close();
		const [, word = "", rest = ""] = header;
		const known = ["open", "find", "rep", "repn", "before", "after"].includes(word);
		changes.push({ op: known ? (word as Change["op"]) : "other", head: known ? rest : line, body: "" });
	}
	close();
	return changes;
}
