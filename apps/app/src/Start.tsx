import type { Agent, AgentId, ConversationId, Limits, Space, SpaceId } from "@vera/client";
import { say as send } from "@vera/client";
import { Face, Segmented, useWords, words } from "@vera/ui";
import { useState } from "react";
import { begin } from "./actions";
import { Composer } from "./Composer";
import type { Drafts } from "./drafts";
import look from "./Start.module.css";

const all = words({
	it: {
		ask: "Cosa posso fare per te?",
		write: "Scrivi a",
		job: "Che lavoro vuoi dare?",
		where: "In quale spazio",
		personal: "Personale",
		never: "Per iniziare una conversazione serve collegarsi al server almeno una volta.",
		who: "Con quale agente",
	},
	en: {
		ask: "What can I do for you?",
		write: "Write to",
		job: "Which job do you want to give?",
		where: "In which space",
		personal: "Personal",
		never: "To start a conversation, connect to the server once first.",
		who: "With which agent",
	},
});

/**
 * The field where something is begun, with the first thing written. It is there at once, connected or not. `job` starts
 * a job; otherwise the words go to the chat with the agent, which they start when there is none. With no agent at all
 * they start a conversation among people.
 */
export function Start({
	spaces,
	agents,
	fixed,
	chat,
	job = false,
	drafts,
	limits,
	focus,
	onStarted,
}: {
	spaces: readonly Space[];
	agents: readonly Agent[];
	/** The one written to, where the screen is theirs: nothing to choose. */
	fixed?: Agent | undefined;
	/** The chat with an agent, when there is one already. */
	chat(agent: Agent): ConversationId | undefined;
	job?: boolean;
	drafts: Drafts;
	limits: Limits;
	focus: boolean;
	onStarted(conversation: ConversationId, agent: AgentId | undefined): void;
}) {
	const say = useWords(all);
	const [chosen, setChosen] = useState<SpaceId>();
	const [who, setWho] = useState<AgentId>();
	const own = spaces.find((s) => s.kind === "personal") ?? spaces[0];
	// A job goes where the person chooses. A chat is where its agent is: the agent's space, or one's own.
	const picked = spaces.find((s) => s.id === (fixed?.space ?? chosen)) ?? own;
	// One's own agents, and those of the space the job is in.
	const usable = job ? agents.filter((one) => one.space === null || one.space === picked?.id) : agents;
	const agent = fixed ?? usable.find((one) => one.id === who) ?? usable[0];
	const space = job || !agent?.space ? picked : spaces.find((s) => s.id === agent.space);
	const placed = job || !agent;
	return (
		<div className={look.foot}>
			{!space && <p className={look.never}>{say.never}</p>}
			{placed && !fixed?.space && spaces.length > 1 && (
				<Segmented
					label={say.where}
					options={spaces.map((s) => ({ value: s.id, label: s.kind === "personal" ? say.personal : s.name }))}
					value={space?.id}
					onChange={setChosen}
				/>
			)}
			{!fixed && usable.length > 1 && (
				<Segmented
					label={say.who}
					options={usable.map((one) => ({
						value: one.id,
						label: one.name,
						icon: <Face look={one.look} size="small" />,
					}))}
					value={agent?.id}
					onChange={setWho}
				/>
			)}
			<Composer
				drafts={drafts}
				field={null}
				limits={limits}
				placeholder={job ? say.job : fixed ? `${say.write} ${fixed.name}` : say.ask}
				disabled={!space}
				focus={focus}
				onSend={async (text) => {
					if (!space) throw new Error("there is no space to start in");
					const there = !job && agent ? chat(agent) : undefined;
					if (there) await send(there, text, there);
					const conversation =
						there ?? (await begin(drafts, space.id, limits.title, text, agent?.id, job ? undefined : agent?.name));
					onStarted(conversation, agent?.id);
				}}
			/>
		</div>
	);
}
