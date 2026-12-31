import type { Message } from "@vera/client";
import { Face, type Look, useWords, words } from "@vera/ui";
import { memo } from "react";
import look from "./Messages.module.css";

const all = words({
	it: { you: "Tu", writing: "Sta scrivendo", stopped: "Interrotto", failed: "Non riuscito", waiting: "In attesa" },
	en: { you: "You", writing: "Writing", stopped: "Stopped", failed: "Failed", waiting: "Waiting" },
});

/** The words of the person on the right, on the colour of the agent. The agent's own stay on the ground, by its face. */
export function Messages({
	messages,
	agent,
	face,
}: {
	messages: readonly Message[];
	agent: string;
	/** How the person chose the agent to look. */
	face?: Look | undefined;
}) {
	return (
		<ol className={look.list} data-colour={face?.colour}>
			{messages.map((message) => (
				<Row key={message.id} message={message} agent={agent} face={face} />
			))}
		</ol>
	);
}

/** Only the message that changed is drawn again, in a conversation of thousands. */
const Row = memo(function Row({ message, agent, face }: { message: Message; agent: string; face: Look | undefined }) {
	const say = useWords(all);
	const mine = message.author.kind === "person";
	const writing = message.state === "writing";
	const how = typeof message.state === "string" ? message.state : message.state.over;
	return (
		<li className={mine ? look.mine : look.theirs} aria-busy={writing} data-how={how}>
			{!mine && face && <Face look={face} state={writing ? "working" : "ready"} />}
			<span className="unseen">{mine ? say.you : agent}</span>
			<p>{message.text}</p>
			{writing && <span className={look.writing} role="img" aria-label={say.writing} />}
			{how !== "done" && how !== "writing" && <span className={look.ending}>{say[how]}</span>}
		</li>
	);
});
