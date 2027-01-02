/** What the screens do with the person's words, apart from the screens, so that it can be tried in any order. */
import {
	type AgentId,
	type ConversationId,
	type JobFolder,
	type Returned,
	type SpaceId,
	say,
	start,
	startWith,
} from "@vera/client";
import type { Drafts } from "./drafts";

/** The longest a name made from a message is, so that it stays a name. */
const NAMED = 80;

/** The first line of the message, cut at a whole character. */
function nameOf(text: string, longest: number): string {
	const line = (text.trim().split("\n", 1)[0] as string).replace(/\s+/g, " ");
	const characters = Array.from(line);
	const most = Math.min(NAMED, longest);
	return characters.length <= most ? line : `${characters.slice(0, most - 1).join("")}…`;
}

/**
 * Starts a conversation with its first message, which is private until its owner opens it. With `agent`, that agent
 * works in it.
 */
export async function begin(
	drafts: Drafts,
	space: SpaceId,
	longestTitle: number,
	text: string,
	agent?: AgentId,
	/** The conversation the job was asked from. */
	origin?: ConversationId,
	/** Where the job works. */
	folder?: JobFolder,
	/** What names the conversation when there are no words: the first file. */
	file = "",
): Promise<ConversationId> {
	const title = nameOf(text.trim() ? text : file, longestTitle);
	const conversation = await (agent
		? startWith(space, title, "private", agent, origin, folder)
		: start(space, title, "private"));
	// The conversation is there also when the message was not saved: the text goes with it, to be sent from its field.
	// It goes under what may already have been written there, and fails the whole send if it cannot be saved.
	await say(conversation, text, null).catch(async () => {
		await drafts.reclaim(conversation, text);
		// Its files are still in the field they were attached in.
		await drafts.move(null, conversation);
	});
	return conversation;
}

/**
 * Puts back in the field of a new conversation what was refused. Each piece is let go as soon as it is there, so that
 * a failure half way leaves every one in one place.
 */
export async function writeAsNew(drafts: Drafts, returned: readonly Returned[], back: Returned): Promise<void> {
	if (back.asked.kind !== "conversation") return drafts.reclaim(null, back.text, back.asked);
	// What was on its way into its field is there, or back where it was, before anything is read.
	await drafts.settled(back.conversation);
	// A conversation that was not started comes back with what was written into it: its own text is only the name made
	// from the first message.
	const messages = returned.filter(
		(other) => other.asked.kind === "message" && other.conversation === back.conversation,
	);
	for (const message of messages) {
		const came = { conversation: message.conversation, files: message.files };
		await drafts.reclaim(null, message.text, message.asked, undefined, came);
	}
	// What was attached in its field goes with it, before its refusal is let go.
	await drafts.move(back.conversation, null);
	// And what was begun in its field and never sent, once nothing is on its way there.
	await drafts.settled(back.conversation);
	const begun = drafts.read(back.conversation);
	const name = messages.length ? "" : back.text;
	await drafts.reclaim(null, [name, begun].filter(Boolean).join("\n"), back.asked);
}
