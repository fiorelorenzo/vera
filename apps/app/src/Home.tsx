import type { Account, ConversationId, Limits, Space, SpaceId } from "@vera/client";
import { Segmented, useWords, words } from "@vera/ui";
import { useState } from "react";
import { startWith } from "./actions";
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
	},
	en: {
		ask: "What can I do for you?",
		where: "In which space",
		personal: "Personal",
		never: "To start a conversation, connect to the server once first.",
	},
});

/** Where a new conversation starts, with the first thing written to it. It is there at once, connected or not. */
export function Home({
	spaces,
	drafts,
	limits,
	focus,
	me,
	onStarted,
}: {
	spaces: readonly Space[];
	drafts: Drafts;
	limits: Limits;
	focus: boolean;
	/** Nothing until it was read. */
	me: Account | undefined;
	onStarted(conversation: ConversationId): void;
}) {
	const say = useWords(all);
	const [chosen, setChosen] = useState<SpaceId>();
	const space = spaces.find((s) => s.id === chosen) ?? spaces.find((s) => s.kind === "personal") ?? spaces[0];
	return (
		<div className={look.home}>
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
				<Composer
					drafts={drafts}
					field={null}
					limits={limits}
					placeholder={say.ask}
					disabled={!space}
					focus={focus}
					onSend={async (text) => {
						if (!space) throw new Error("there is no space to start in");
						const conversation = await startWith(drafts, space.id, limits.title, text);
						onStarted(conversation);
					}}
				/>
			</div>
		</div>
	);
}
