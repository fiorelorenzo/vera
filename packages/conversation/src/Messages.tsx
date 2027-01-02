import type { Message, MessageId, Work } from "@vera/client";
import { Dots, Face, IconButton, type Look, useWords, words } from "@vera/ui";
import { Fragment, memo } from "react";
import { Attached } from "./Attached";
import { read as readComments } from "./comments";
import { inParts, Markdown } from "./Markdown";
import look from "./Messages.module.css";
import { Segment, same } from "./Work";

const all = words({
	it: {
		you: "Tu",
		writing: "Sta scrivendo",
		stopped: "Fermato",
		failed: "Non riuscito",
		waiting: "In attesa di invio",
		cancel: "Annulla",
		pending: "Non ancora letto dall'agente",
		removing: "Lo stai ritirando: il computer non ha ancora risposto",
		queued: "In coda: parte quando l'agente ha finito",
		held: "In attesa: il lavoro si è fermato prima che l'agente lo leggesse",
		unread: "Non si sa se l'agente l'ha letto: il computer che lo aveva si è perso",
		aside: "Solo per le persone: l'agente riceve solo le parole di chi gli ha dato il lavoro",
		sendNow: "Invia ora",
		sendHeld: "Invia",
		takeBack: "Ritira",
		leaving: "Richiesta in invio…",
		on: (file: string, line: number) => `${file}, riga ${line}`,
	},
	en: {
		you: "You",
		writing: "Writing",
		stopped: "Stopped",
		failed: "Failed",
		waiting: "Waiting to be sent",
		cancel: "Cancel",
		pending: "Not read by the agent yet",
		removing: "Being taken back: the computer has not answered yet",
		queued: "Queued: it leaves when the agent has finished",
		held: "Waiting: the work stopped before the agent read it",
		unread: "Not known whether the agent read it: the computer that had it was lost",
		aside: "For the people only: the agent is given the words of who gave it the work",
		sendNow: "Send now",
		sendHeld: "Send",
		takeBack: "Take back",
		leaving: "Sending the request…",
		on: (file: string, line: number) => `${file}, line ${line}`,
	},
});

/**
 * How many messages are drawn, mounted and skipped off the screen together. A conversation of thousands is built a
 * group at a time from the end, and a piece of an answer redraws only the last group.
 */
export const GROUP = 25;

/** Where a message of the person stands with the agent, when there is something to say. */
export type Mark = "pending" | "queued" | "held" | "removing" | "unread" | "aside";

export type Marked = {
	marks: ReadonlyMap<MessageId, Mark>;
	/** Messages something was asked about that the server has not confirmed. */
	leaving: ReadonlySet<MessageId>;
	onSendNow(message: Message): void;
	onTakeBack(message: Message): void;
};

type Said = {
	agent: string;
	/** How the person chose the agent to look. */
	face?: Look | undefined;
	/** Takes back a message that has not left. */
	onCancel?: ((message: Message) => void) | undefined;
	onSendNow?: ((message: Message) => void) | undefined;
	onTakeBack?: ((message: Message) => void) | undefined;
};

/** The words of the person on the right, on the colour of the agent. The agent's own stay on the ground, by its face. */
export function Messages({
	messages,
	agent,
	face,
	onCancel,
	from = 0,
	work,
	marked,
}: Said & {
	messages: readonly Message[];
	from?: number;
	/** What the agent did after each message. */
	work?: ReadonlyMap<string | null, readonly Work[]> | undefined;
	marked?: Marked | undefined;
}) {
	const groups = [];
	for (let group = from; group * GROUP < messages.length; group++) {
		const start = group * GROUP;
		groups.push(
			<Group
				key={group}
				messages={messages.slice(start, start + GROUP)}
				work={messages.slice(start, start + GROUP).map((message) => work?.get(message.id))}
				marks={messages.slice(start, start + GROUP).map((message) => {
					const mark = marked?.marks.get(message.id);
					return mark && marked?.leaving.has(message.id) ? (`${mark} leaving` as const) : mark;
				})}
				onSendNow={marked?.onSendNow}
				onTakeBack={marked?.onTakeBack}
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

type Shown = Mark | `${Mark} leaving` | undefined;

type Grouped = Said & {
	messages: readonly Message[];
	work: readonly (readonly Work[] | undefined)[];
	marks: readonly Shown[];
	before: Message["author"] | undefined;
};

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
	function Group({ messages, work, marks, before, agent, face, onCancel, onSendNow, onTakeBack }: Grouped) {
		return (
			<div className={look.group}>
				{messages.map((message, at) => {
					const after = work[at];
					return (
						<Fragment key={message.id}>
							<Row
								message={message}
								agent={agent}
								face={face}
								// A run is what one author says in a row: the face is by its first words.
								first={!sameAuthor(at ? messages[at - 1]?.author : before, message.author)}
								mark={marks[at]}
								onCancel={onCancel}
								onSendNow={onSendNow}
								onTakeBack={onTakeBack}
							/>
							{after && (
								// biome-ignore lint/a11y/useSemanticElements: see the list above
								<div role="listitem" className={look.after} data-after={message.id} data-faced={!!face || undefined}>
									<Segment items={after} />
								</div>
							)}
						</Fragment>
					);
				})}
			</div>
		);
	},
	(a, b) =>
		a.agent === b.agent &&
		a.onCancel === b.onCancel &&
		a.onSendNow === b.onSendNow &&
		a.onTakeBack === b.onTakeBack &&
		same(a.marks, b.marks) &&
		a.work.length === b.work.length &&
		a.work.every((items, at) => items === b.work[at] || same(items, b.work[at])) &&
		sameFace(a.face, b.face) &&
		sameAuthor(a.before, b.before) &&
		a.messages.length === b.messages.length &&
		a.messages.every((message, at) => message === b.messages[at]),
);

type Drawn = Said & { message: Message; first: boolean; mark: Shown };

/** The words of the person: comments on lines are shown as what they are on, not as they travel. */
function Mine({ text }: { text: string }) {
	const say = useWords(all);
	const comments = readComments(text);
	if (!comments) return <p>{inParts(text)}</p>;
	return (
		<div className={look.comments}>
			{comments.map((one) => (
				<p key={one.id}>
					<strong>{say.on(one.path.slice(one.path.lastIndexOf("/") + 1), one.line)}</strong>
					{one.text}
				</p>
			))}
		</div>
	);
}

/** Why a message of the person has not been read, and what they can do about it. */
function Standing({
	mark,
	message,
	onSendNow,
	onTakeBack,
}: {
	mark: NonNullable<Shown>;
	message: Message;
	onSendNow: ((message: Message) => void) | undefined;
	onTakeBack: ((message: Message) => void) | undefined;
}) {
	const say = useWords(all);
	const [kind, leaving] = mark.split(" ") as [Mark, "leaving" | undefined];
	return (
		<span className={look.standing} data-mark={kind}>
			<span>
				{leaving ? say.leaving : say[kind]}
				{/* What is still to happen without the person: a held one, or one nobody will read, waits for them. */}
				{(leaving || kind === "pending" || kind === "queued" || kind === "removing") && (
					<>
						{" "}
						<Dots />
					</>
				)}
			</span>
			{/* Together, so that one never goes on a line without the other. */}
			<span>
				{!leaving && (kind === "queued" || kind === "held") && onSendNow && (
					<IconButton
						icon="send"
						label={kind === "held" ? say.sendHeld : say.sendNow}
						onClick={() => onSendNow(message)}
					/>
				)}
				{!leaving && (kind === "queued" || kind === "held" || kind === "pending") && onTakeBack && (
					<IconButton icon="undo" label={say.takeBack} onClick={() => onTakeBack(message)} />
				)}
			</span>
		</span>
	);
}

const Row = memo(
	function Row({ message, agent, face, first, mark, onCancel, onSendNow, onTakeBack }: Drawn) {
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
				{message.files.length > 0 && (
					<Attached files={message.files} mine={mine} sending={message.sending ?? undefined} />
				)}
				{mine ? message.text && <Mine text={message.text} /> : <Markdown text={message.text} />}
				{mark && mine && <Standing mark={mark} message={message} onSendNow={onSendNow} onTakeBack={onTakeBack} />}
				{writing && (
					<span className={look.writing} role="img" aria-label={say.writing}>
						<Dots />
					</span>
				)}
				{how !== "done" && how !== "writing" && (
					<span className={look.ending}>
						{say[how]}
						{how === "waiting" && <Dots />}
						{how === "waiting" && onCancel && (
							<IconButton icon="close" label={say.cancel} onClick={() => onCancel(message)} />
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
		a.mark === b.mark &&
		a.onCancel === b.onCancel &&
		a.onSendNow === b.onSendNow &&
		a.onTakeBack === b.onTakeBack &&
		sameFace(a.face, b.face),
);
