/** How the frame reads the server's records: which conversation is the chat with an agent, and what an agent is doing. */
import type { Agent, ConversationId, Listed, Space } from "@vera/client";

/**
 * The conversation that is the person's chat with an agent: private, theirs, in the agent's space or their own, and the
 * oldest of those. Ids are UUIDv7, so the smallest is the oldest on every device. Every other conversation with the
 * agent is a job. The server is to mark the chat itself: then this rule goes.
 */
export function chatWith(
	conversations: readonly Listed[],
	spaces: readonly Space[],
	agent: Agent,
): ConversationId | undefined {
	const home = agent.space ?? spaces.find((space) => space.kind === "personal")?.id;
	let oldest: ConversationId | undefined;
	for (const talk of conversations)
		if (talk.agent === agent.id && talk.yours && talk.reach === "private" && talk.space === home)
			if (oldest === undefined || talk.id < oldest) oldest = talk.id;
	return oldest;
}

/** What an agent is doing, over all its conversations: what waits for the person comes first. */
export function doing(conversations: readonly Listed[], agent: Agent): { asks: number; working: boolean } {
	let asks = 0;
	let working = false;
	for (const talk of conversations) {
		if (talk.agent !== agent.id) continue;
		if (talk.stands === "asks" && talk.yours) asks++;
		else if (talk.stands === "working") working = true;
	}
	return { asks, working };
}
