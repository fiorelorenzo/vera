/* Comments on lines of the changes travel as words to the agent: each names its file and line, quotes what was
   touched and then says it. The agent answers each with a tool of ours, by the id. */
import type { Message, Work } from "@vera/client";

export type Comment = {
	id: string;
	path: string;
	/** The number of the first line, as the difference showed it. */
	line: number;
	/** The last one of a passage. */
	last?: number | undefined;
	/** The lines were taken out: their numbers are of before. */
	removed: boolean;
	quote: readonly string[];
	text: string;
	/** What the agent answered. */
	answer?: string | undefined;
	/** Still being written in its box: it does not leave with the others. */
	begun?: boolean | undefined;
	/** Written on what no commit holds, as the list showed it: where it is put back. */
	unsaved?: boolean | undefined;
};

const HEAD = /^(.+):(-?)(\d+)(?:-(\d+))? \[#([a-z0-9]{4,8})\]$/;

/** One message of the person, with all that they wrote. */
export const written = (comments: readonly Comment[]): string =>
	comments
		.map((one) => {
			const passage = one.last !== undefined && one.last > one.line ? `-${one.last}` : "";
			const head = `${one.path}:${one.removed ? "-" : ""}${one.line}${passage} [#${one.id}]`;
			return [head, ...one.quote.map((line) => `> ${line}`), one.text.trim()].join("\n");
		})
		.join("\n\n");

/** The comments a message holds, when it is nothing but comments. */
export function read(text: string): Comment[] | undefined {
	const lines = text.split("\n");
	if (!HEAD.test(lines[0] ?? "")) return undefined;
	const found: (Comment & { said: string[] })[] = [];
	for (let at = 0; at < lines.length; at++) {
		const head = HEAD.exec(lines[at] as string);
		const current = found.at(-1);
		// A head starts a comment at the start, or after the empty line that parts two.
		if (head && (at === 0 || lines[at - 1] === "")) {
			const quote: string[] = [];
			while (lines[at + 1]?.startsWith("> ")) quote.push((lines[++at] as string).slice(2));
			const [, path = "", removed, line, last, id = ""] = head;
			found.push({
				id,
				path,
				line: Number(line),
				last: last === undefined ? undefined : Number(last),
				removed: removed === "-",
				quote,
				text: "",
				said: [],
			});
		} else current?.said.push(lines[at] as string);
	}
	return found.map(({ said, ...one }) => ({ ...one, text: said.join("\n").trim() }));
}

/** Every comment the person sent in a conversation, with the answers the agent gave. */
export function sent(messages: readonly Message[], work: readonly Work[]): Comment[] {
	const answers = new Map<string, string>();
	for (const one of work) {
		if (one.did !== "step" || one.tool !== "answer_comment") continue;
		try {
			const { id, answer } = JSON.parse(one.input) as { id?: unknown; answer?: unknown };
			if (typeof id === "string" && typeof answer === "string") answers.set(id.replace(/^#/, ""), answer);
		} catch {
			// Shortened: too long to be shown under a line.
		}
	}
	return messages.flatMap((message) =>
		message.author.kind === "person"
			? (read(message.text) ?? []).map((one) => ({ ...one, answer: answers.get(one.id) }))
			: [],
	);
}

/** An id no other comment of a conversation is likely to have. */
export const commentId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 6);
