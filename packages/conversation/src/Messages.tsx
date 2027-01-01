import type { Message, MessageId } from "@vera/client";
import { Button, Face, type Look, useWords, words } from "@vera/ui";
import { memo } from "react";
import { inParts, Markdown } from "./Markdown";
import look from "./Messages.module.css";

const all = words({
	it: {
		you: "Tu",
		writing: "Sta scrivendo",
		stopped: "Interrotto",
		failed: "Non riuscito",
		waiting: "In attesa di invio",
		cancel: "Annulla",
	},
	en: {
		you: "You",
		writing: "Writing",
		stopped: "Stopped",
		failed: "Failed",
		waiting: "Waiting to be sent",
		cancel: "Cancel",
	},
});

/**
 * How many messages are drawn, mounted and skipped off the screen together. A conversation of thousands is built a
 * group at a time from the end, and a piece of an answer redraws only the last group.
 */
export const GROUP = 25;

type Said = {
	agent: string;
	/** How the person chose the agent to look. */
	face?: Look | undefined;
	/** Takes back a message that has not left. */
	onCancel?: ((message: Message) => void) | undefined;
};

/** The words of the person on the right, on the colour of the agent. The agent's own stay on the ground, by its face. */
export function Messages({
	messages,
	agent,
	face,
	onCancel,
	from = 0,
}: Said & { messages: readonly Message[]; from?: number }) {
	const groups = [];
	for (let group = from; group * GROUP < messages.length; group++) {
		const start = group * GROUP;
		groups.push(
			<Group
				key={group}
				messages={messages.slice(start, start + GROUP)}
				before={messages[start - 1]?.author}
				agent={agent}
				face={face}
				onCancel={onCancel}
			/>,
		);
	}
	return (
		// Not an `ol`: the groups stand between the list and its items, and a `div` with no role is not seen there.
		// biome-ignore lint/a11y/useSemanticElements: see above
		<div role="list" className={look.list} data-colour={face?.colour} data-groups="">
			{groups}
		</div>
	);
}

type Grouped = Said & { messages: readonly Message[]; before: Message["author"] | undefined };

/**
 * A screen may build the face anew each time it draws, so it is compared by what it holds. Otherwise every message of a
 * conversation of thousands would be drawn again for each piece of an answer.
 */
function sameFace(a: Look | undefined, b: Look | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	const [one, other] = [Object.entries(a), b as Record<string, unknown>];
	return one.length === Object.keys(other).length && one.every(([key, value]) => other[key] === value);
}

const sameAuthor = (a: Message["author"] | undefined, b: Message["author"] | undefined) =>
	a?.kind === b?.kind && a?.id === b?.id;

const Group = memo(
	function Group({ messages, before, agent, face, onCancel }: Grouped) {
		return (
			<div className={look.group}>
				{messages.map((message, at) => (
					<Row
						key={message.id}
						message={message}
						agent={agent}
						face={face}
						// A run is what one author says in a row: the face is by its first words.
						first={!sameAuthor(at ? messages[at - 1]?.author : before, message.author)}
						onCancel={onCancel}
					/>
				))}
			</div>
		);
	},
	(a, b) =>
		a.agent === b.agent &&
		a.onCancel === b.onCancel &&
		sameFace(a.face, b.face) &&
		sameAuthor(a.before, b.before) &&
		a.messages.length === b.messages.length &&
		a.messages.every((message, at) => message === b.messages[at]),
);

type Drawn = Said & { message: Message; first: boolean };

const Row = memo(
	function Row({ message, agent, face, first, onCancel }: Drawn) {
		const say = useWords(all);
		const mine = message.author.kind === "person";
		const writing = message.state === "writing";
		const how = typeof message.state === "string" ? message.state : message.state.over;
		return (
			// biome-ignore lint/a11y/useSemanticElements: see the list above
			<div
				role="listitem"
				className={mine ? look.mine : look.theirs}
				data-message={message.id as MessageId}
				aria-busy={writing}
				data-how={how}
				data-faced={(!mine && !!face) || undefined}
			>
				{!mine && face && first && <Face look={face} state={writing ? "working" : "ready"} />}
				<span className="unseen">{mine ? say.you : agent}</span>
				{mine ? <p>{inParts(message.text)}</p> : <Markdown text={message.text} />}
				{writing && <span className={look.writing} role="img" aria-label={say.writing} />}
				{how !== "done" && how !== "writing" && (
					<span className={look.ending}>
						{say[how]}
						{how === "waiting" && onCancel && (
							<Button kind="quiet" onClick={() => onCancel(message)}>
								{say.cancel}
							</Button>
						)}
					</span>
				)}
			</div>
		);
	},
	(a, b) =>
		a.message === b.message &&
		a.agent === b.agent &&
		a.first === b.first &&
		a.onCancel === b.onCancel &&
		sameFace(a.face, b.face),
);
