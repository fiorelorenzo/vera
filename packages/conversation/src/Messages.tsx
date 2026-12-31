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
		// biome-ignore lint/a11y/noRedundantRoles: Safari forgets that a list without bullets is a list
		<ol role="list" className={look.list} data-colour={face?.colour}>
			{messages.map((message, at) => {
				// A run is what one author says in a row: the face is by its first words.
				const before = messages[at - 1]?.author;
				const first = before?.kind !== message.author.kind || before.id !== message.author.id;
				return <Row key={message.id} message={message} agent={agent} face={face} first={first} />;
			})}
		</ol>
	);
}

type Drawn = { message: Message; agent: string; face: Look | undefined; first: boolean };

/**
 * A screen may build the face anew each time it draws, so it is compared by what it holds. Otherwise every message of a
 * conversation of thousands would be drawn again for each piece of an answer.
 */
function same(a: Drawn, b: Drawn): boolean {
	if (a.message !== b.message || a.agent !== b.agent || a.first !== b.first) return false;
	if (a.face === b.face) return true;
	if (!a.face || !b.face) return false;
	const [one, other] = [Object.entries(a.face), b.face as Record<string, unknown>];
	return one.length === Object.keys(other).length && one.every(([key, value]) => other[key] === value);
}

const Row = memo(function Row({ message, agent, face, first }: Drawn) {
	const say = useWords(all);
	const mine = message.author.kind === "person";
	const writing = message.state === "writing";
	const how = typeof message.state === "string" ? message.state : message.state.over;
	return (
		<li
			className={mine ? look.mine : look.theirs}
			aria-busy={writing}
			data-how={how}
			data-faced={(!mine && !!face) || undefined}
		>
			{!mine && face && first && <Face look={face} state={writing ? "working" : "ready"} />}
			<span className="unseen">{mine ? say.you : agent}</span>
			<p>{message.text}</p>
			{writing && <span className={look.writing} role="img" aria-label={say.writing} />}
			{how !== "done" && how !== "writing" && <span className={look.ending}>{say[how]}</span>}
		</li>
	);
}, same);
