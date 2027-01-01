/** How the frame reads the server's records: which conversation is the chat with an agent, and what an agent is doing. */
import type { Agent, AgentId, ConversationId, Listed } from "@vera/client";

/** The person's chat with each agent, by the agent. Every other conversation with an agent is a job. */
export const chatsOf = (conversations: readonly Listed[]): ReadonlyMap<AgentId, ConversationId> =>
	new Map(conversations.flatMap((talk) => (talk.chat && talk.yours && talk.agent ? [[talk.agent, talk.id]] : [])));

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
