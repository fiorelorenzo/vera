import type { Account, Agent, AgentId, ConversationId, Limits, Space, SpaceId } from "@vera/client";
import { Face, Segmented, useWords, words } from "@vera/ui";
import { type ReactNode, useState } from "react";
import { begin } from "./actions";
import { Composer } from "./Composer";
import type { Drafts } from "./drafts";
import look from "./Home.module.css";
import { CodesReminder } from "./Recovery";

const all = words({
	it: {
		ask: "Cosa posso fare per te?",
		where: "In quale spazio",
		personal: "Personale",
		never: "Per iniziare una conversazione serve collegarsi al server almeno una volta.",
		who: "Con quale agente",
	},
	en: {
		ask: "What can I do for you?",
		where: "In which space",
		personal: "Personal",
		never: "To start a conversation, connect to the server once first.",
		who: "With which agent",
	},
});

/** Where a new conversation starts, with the first thing written to it. It is there at once, connected or not. */
export function Home({
	spaces,
	agents,
	drafts,
	limits,
	focus,
	preferred,
	start,
	me,
	onStarted,
}: {
	spaces: readonly Space[];
	agents: readonly Agent[];
	drafts: Drafts;
	limits: Limits;
	focus: boolean;
	/** The agent to start with, chosen a moment ago. */
	preferred?: AgentId | undefined;
	/** What is still missing before a first answer. */
	start: ReactNode;
	/** Nothing until it was read. */
	me: Account | undefined;
	onStarted(conversation: ConversationId): void;
}) {
	const say = useWords(all);
	const [chosen, setChosen] = useState<SpaceId>();
	const space = spaces.find((s) => s.id === chosen) ?? spaces.find((s) => s.kind === "personal") ?? spaces[0];
	const [who, setWho] = useState(preferred);
	// One's own agents, and those of the space the conversation is in.
	const usable = agents.filter((one) => one.space === null || one.space === space?.id);
	const agent = usable.find((one) => one.id === who) ?? usable[0];
	return (
		<div className={look.home}>
			<div className={look.above}>
				<div className={look.start}>{start}</div>
			</div>
			<div className={look.foot}>
				{me && <CodesReminder key={me.id} me={me} />}
				{!space && <p className={look.never}>{say.never}</p>}
				{spaces.length > 1 && (
					<Segmented
						label={say.where}
						options={spaces.map((s) => ({ value: s.id, label: s.kind === "personal" ? say.personal : s.name }))}
						value={space?.id}
						onChange={setChosen}
					/>
				)}
				{usable.length > 1 && (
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
					placeholder={say.ask}
					disabled={!space}
					focus={focus}
					onSend={async (text) => {
						if (!space) throw new Error("there is no space to start in");
						const conversation = await begin(drafts, space.id, limits.title, text, agent?.id);
						onStarted(conversation);
					}}
				/>
			</div>
		</div>
	);
}
