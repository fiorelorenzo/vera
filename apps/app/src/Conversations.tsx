import {
	type Agent,
	type ConversationId,
	dismiss,
	type Listed,
	type Listing,
	type Returned,
	type Space,
} from "@vera/client";
import { Refused } from "@vera/conversation";
import { EmptyState, Face, type FaceState, List, plural, Row, useFormats, useWords, words } from "@vera/ui";
import { memo } from "react";
import look from "./Conversations.module.css";
import type { Field } from "./drafts";

const all = words({
	it: {
		conversations: "Conversazioni",
		personal: "Personale",
		updated: "aggiornate alle",
		none: "Nessuna conversazione",
		write: "Scrivi un messaggio per iniziarne una.",
		waiting: "In attesa di invio",
		refused: "Non inviato",
		unsent: plural({ one: "{n} messaggio in attesa di invio", other: "{n} messaggi in attesa di invio" }),
		draft: "Bozza",
		notSent: "Non inviati",
		asks: "Aspetta te",
		working: "Al lavoro",
		done: "Completato",
		stopped: "Fermato",
		failed: "Non riuscito",
	},
	en: {
		conversations: "Conversations",
		personal: "Personal",
		updated: "updated at",
		none: "No conversations",
		write: "Write a message to start one.",
		waiting: "Waiting to be sent",
		refused: "Not sent",
		unsent: plural({ one: "{n} message waiting to be sent", other: "{n} messages waiting to be sent" }),
		draft: "Draft",
		notSent: "Not sent",
		asks: "Waiting for you",
		working: "Working",
		done: "Done",
		stopped: "Stopped",
		failed: "Failed",
	},
});

/** How the face of the agent says where its work stands. */
export const FACE: Record<NonNullable<Listed["stands"]>, FaceState> = {
	asks: "waiting",
	working: "working",
	done: "done",
	stopped: "stopped",
	failed: "stopped",
};

export const rowId = (conversation: ConversationId) => `talk-${conversation}`;

/** The list, by space when there are several, the last one touched first. */
export const Conversations = memo(function Conversations({
	list,
	agents,
	drafted,
	current,
	since,
	onOpen,
	onRewrite,
}: {
	list: Listing;
	agents: readonly Agent[];
	drafted: ReadonlySet<Field>;
	current: ConversationId | null;
	/** When the connection was lost: what is listed is as it was then. */
	since: number | undefined;
	onOpen(conversation: ConversationId): void;
	/** Puts back in the field of a new conversation what was refused. */
	onRewrite(returned: Returned): void;
}) {
	const say = useWords(all);
	const format = useFormats();
	const here = new Set(list.conversations.map((talk) => talk.id));
	// What was refused with its conversation has no other place to be shown.
	const homeless = list.returned.filter((returned) => !here.has(returned.conversation));
	const refused = new Set(list.returned.map((returned) => returned.conversation));
	const today = new Date().toDateString();
	const row = (talk: Listed) => {
		// What needs the person first, then what has not left, then where the work stands.
		const detail =
			talk.stands === "asks"
				? say.asks
				: talk.waiting
					? say.waiting
					: refused.has(talk.id)
						? say.refused
						: talk.unsent
							? say.unsent(talk.unsent)
							: drafted.has(talk.id)
								? say.draft
								: talk.stands
									? say[talk.stands]
									: undefined;
		const tone =
			talk.stands === "asks"
				? ("waiting" as const)
				: (!talk.waiting && refused.has(talk.id)) || talk.stands === "failed"
					? ("stopped" as const)
					: undefined;
		const agent = agents.find((one) => one.id === talk.agent) ?? talk.worker;
		return (
			<Row
				key={talk.id}
				id={rowId(talk.id)}
				title={talk.title}
				meta={new Date(talk.at).toDateString() === today ? format.time(talk.at) : format.day(talk.at)}
				{...(detail ? { detail } : {})}
				{...(tone ? { tone } : {})}
				{...(agent
					? {
							leading: (
								<Face
									look={agent.look}
									state={talk.stands ? FACE[talk.stands] : "ready"}
									size="small"
									name={agent.name}
								/>
							),
						}
					: {})}
				current={talk.id === current}
				onOpen={() => onOpen(talk.id)}
			/>
		);
	};
	const name = (space: Space) => (space.kind === "personal" ? say.personal : space.name);
	// One's own space first, then the others by name.
	const spaces = [...list.spaces].sort(
		(a, b) => Number(b.kind === "personal") - Number(a.kind === "personal") || a.name.localeCompare(b.name),
	);
	return (
		<nav className={look.conversations} aria-label={say.conversations}>
			<h2>
				{say.conversations}
				{since !== undefined && <small>{`, ${say.updated} ${format.time(since)}`}</small>}
			</h2>
			{homeless.length > 0 && (
				<section className={look.refused} aria-label={say.notSent}>
					{homeless.map((returned) => (
						<Refused
							key={"message" in returned.asked ? returned.asked.message : returned.conversation}
							of={returned.asked.kind === "message" ? "message" : "conversation"}
							text={returned.text}
							why={returned.why}
							onRewrite={() => onRewrite(returned)}
							onRemove={() => dismiss(returned.asked)}
						/>
					))}
				</section>
			)}
			{list.conversations.length === 0 ? (
				<EmptyState title={say.none}>{say.write}</EmptyState>
			) : spaces.length > 1 ? (
				spaces.map((space) => {
					const talks = list.conversations.filter((talk) => talk.space === space.id);
					return (
						talks.length > 0 && (
							<section key={space.id}>
								<h3>{name(space)}</h3>
								<List label={name(space)}>{talks.map(row)}</List>
							</section>
						)
					);
				})
			) : (
				<List label={say.conversations}>{list.conversations.map(row)}</List>
			)}
		</nav>
	);
});
