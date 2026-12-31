import { type ConversationId, type Limits, type Space, type SpaceId, say as send, start } from "@vera/client";
import { Segmented, useWords, words } from "@vera/ui";
import { useState } from "react";
import { Composer } from "./Composer";
import type { Drafts } from "./drafts";
import look from "./Home.module.css";

const all = words({
	it: {
		ask: "Cosa posso fare per te?",
		where: "In quale spazio",
		personal: "Personale",
		never: "Per iniziare una conversazione serve collegarsi al server almeno una volta.",
	},
	en: {
		ask: "What can I do for you?",
		where: "In which space",
		personal: "Personal",
		never: "To start a conversation, connect to the server once first.",
	},
});

/** The longest a name made from a message is, so that it stays a name. */
const NAMED = 80;

/** The first line of the message, cut at a whole character. */
function nameOf(text: string, longest: number): string {
	const line = (text.trim().split("\n", 1)[0] as string).replace(/\s+/g, " ");
	const characters = Array.from(line);
	const most = Math.min(NAMED, longest);
	return characters.length <= most ? line : `${characters.slice(0, most - 1).join("")}…`;
}

/** Where a new conversation starts, with the first thing written to it. It is there at once, connected or not. */
export function Home({
	spaces,
	drafts,
	limits,
	filled,
	focus,
	onStarted,
}: {
	spaces: readonly Space[];
	drafts: Drafts;
	limits: Limits;
	/** Changes when a text was put in the field from outside it. */
	filled: number;
	focus: boolean;
	onStarted(conversation: ConversationId): void;
}) {
	const say = useWords(all);
	const [chosen, setChosen] = useState<SpaceId>();
	const space = spaces.find((s) => s.id === chosen) ?? spaces.find((s) => s.kind === "personal") ?? spaces[0];
	return (
		<div className={look.home}>
			<h2>{say.ask}</h2>
			<div className={look.foot}>
				{!space && <p className={look.never}>{say.never}</p>}
				{spaces.length > 1 && (
					<Segmented
						label={say.where}
						options={spaces.map((s) => ({ value: s.id, label: s.kind === "personal" ? say.personal : s.name }))}
						value={space?.id}
						onChange={setChosen}
					/>
				)}
				<Composer
					key={filled}
					drafts={drafts}
					field={null}
					limits={limits}
					placeholder={say.ask}
					disabled={!space}
					focus={focus}
					onSend={async (text) => {
						if (!space) return;
						// A conversation is private until its owner opens it.
						const conversation = await start(space.id, nameOf(text, limits.title), "private");
						// The conversation is there also when the message was not saved: the text goes with it, to be sent
						// from its field.
						await send(conversation, text).catch(() => drafts.write(conversation, text));
						onStarted(conversation);
					}}
				/>
			</div>
		</div>
	);
}
