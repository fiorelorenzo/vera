import {
	type Agent,
	type ConversationId,
	dismiss,
	type Listed,
	type Listing,
	type Returned,
	type Space,
} from "@vera/client";
import { MODE_ICONS, Refused, useRestarts } from "@vera/conversation";
import { Face, type FaceState, Icon, IconButton, List, plural, Row, useFormats, useWords, words } from "@vera/ui";
import { memo } from "react";
import type { Field } from "./drafts";
import look from "./Jobs.module.css";
import { KEY, shortcut } from "./keys";

const all = words({
	it: {
		jobs: "Lavori",
		new: "Nuovo lavoro",
		forYou: "Per te",
		inProgress: "In corso",
		finished: "Finiti",
		other: "Altri",
		alone: "Senza agente",
		personal: "Personale",
		updated: "aggiornate alle",
		none: "Nessun lavoro",
		off: "spento",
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
		yolo: "Yolo",
	},
	en: {
		jobs: "Jobs",
		new: "New job",
		forYou: "For you",
		inProgress: "In progress",
		finished: "Finished",
		other: "Others",
		alone: "No agent",
		personal: "Personal",
		updated: "updated at",
		none: "No jobs",
		off: "off",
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
		yolo: "Yolo",
	},
});

/** How the face of the agent says where its work stands. */
export const FACE: Record<NonNullable<Listed["stands"]>, FaceState> = {
	asks: "waiting",
	// It rests until the plan restarts: nothing is asked of anybody.
	waits: "asleep",
	working: "working",
	done: "done",
	stopped: "stopped",
	failed: "stopped",
};

export const rowId = (conversation: ConversationId) => `talk-${conversation}`;

/**
 * The jobs beside the chat: what waits for the person, what runs, what is finished. The chats with the agents are not
 * here: they are reached from the top. Conversations that no agent works in come last.
 */
export const Jobs = memo(function Jobs({
	list,
	agents,
	chats,
	drafted,
	current,
	since,
	onOpen,
	onNew,
	onRewrite,
}: {
	list: Listing;
	agents: readonly Agent[];
	/** The conversations that are chats with an agent. */
	chats: ReadonlySet<ConversationId>;
	drafted: ReadonlySet<Field>;
	current: ConversationId | null;
	/** When the connection was lost: what is listed is as it was then. */
	since: number | undefined;
	onOpen(conversation: ConversationId): void;
	/** Starts a job with the agent in view. */
	onNew(): void;
	/** Puts back in the field of a new conversation what was refused. */
	onRewrite(returned: Returned): void;
}) {
	const say = useWords(all);
	const format = useFormats();
	const restarts = useRestarts();
	const here = new Set(list.conversations.map((talk) => talk.id));
	// What was refused with its conversation has no other place to be shown.
	const homeless = list.returned.filter((returned) => !here.has(returned.conversation));
	const refused = new Set(list.returned.map((returned) => returned.conversation));
	const row = (talk: Listed) => {
		// What needs the person first, then what has not left, then where the work stands.
		const state =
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
								: talk.stands === "waits"
									? restarts(Number(talk.resumes_at))
									: talk.stands
										? say[talk.stands]
										: undefined;
		// Where it runs, and that it waits for a computer that is off.
		const where = talk.computer && (talk.computer.on ? talk.computer.name : `${talk.computer.name}, ${say.off}`);
		const detail = [state, where].filter(Boolean).join(" · ");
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
				// Somebody else's chat, opened to the person, has no title of its own.
				title={talk.title || (agent?.name ?? say.jobs)}
				{...(detail ? { detail } : {})}
				{...(tone ? { tone } : {})}
				// On its way or at work: what the line says is still going on.
				waiting={talk.stands !== "asks" && (talk.waiting || talk.unsent > 0 || talk.stands === "working")}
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
				{...(talk.mode === "yolo"
					? {
							trailing: (
								<span className={look.yolo} role="img" aria-label={say.yolo}>
									<Icon name={MODE_ICONS.yolo} />
								</span>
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
	const jobs = list.conversations.filter((talk) => !chats.has(talk.id));
	const bySpace = (talks: readonly Listed[]) =>
		spaces.map((space) => ({
			key: space.id,
			name: name(space),
			talks: talks.filter((talk) => talk.space === space.id),
		}));
	const withAgent = jobs.filter((talk) => talk.agent);
	const alone = jobs.filter((talk) => !talk.agent);
	const mine = withAgent.filter((talk) => talk.yours);
	const needs = (talk: Listed) => talk.stands === "asks" || talk.stands === "stopped" || talk.stands === "failed";
	// With no agent anywhere there is nothing to tell apart: the conversations, by space when there are several.
	const groups = withAgent.length
		? [
				{ key: "you", name: say.forYou, talks: mine.filter(needs) },
				{
					key: "running",
					name: say.inProgress,
					talks: mine.filter((talk) => talk.stands === "working" || talk.stands === "waits"),
				},
				{ key: "finished", name: say.finished, talks: mine.filter((talk) => talk.stands === "done") },
				// Not sent yet, or nothing said of them: not finished.
				{ key: "other", name: say.other, talks: mine.filter((talk) => !talk.stands) },
				// What others started, and shared.
				...bySpace(withAgent.filter((talk) => !talk.yours)),
				{ key: "alone", name: say.alone, talks: alone },
			]
		: spaces.length > 1
			? bySpace(alone)
			: [{ key: "all", name: undefined, talks: alone }];
	return (
		<nav className={look.jobs} aria-label={say.jobs} data-list="">
			<div className={look.head}>
				<h2>
					{say.jobs}
					{since !== undefined && <small>{`, ${say.updated} ${format.time(since)}`}</small>}
				</h2>
				<IconButton
					icon="plus"
					label={say.new}
					tip={`${say.new} (${shortcut("N")})`}
					aria-keyshortcuts={`${KEY}+N`}
					onClick={onNew}
				/>
			</div>
			{homeless.length > 0 && (
				<section className={look.refused} aria-label={say.notSent}>
					{homeless.map((returned) => (
						<Refused
							key={"message" in returned.asked ? returned.asked.message : returned.conversation}
							of={returned.asked.kind === "message" ? "message" : "conversation"}
							text={returned.text}
							files={returned.files}
							why={returned.why}
							onRewrite={() => onRewrite(returned)}
							onRemove={() => dismiss(returned.asked)}
						/>
					))}
				</section>
			)}
			{jobs.length === 0 ? (
				<p className={look.none}>{say.none}</p>
			) : (
				groups.map(
					(group) =>
						group.talks.length > 0 && (
							<section key={group.key}>
								{group.name && <h3>{group.name}</h3>}
								<List label={group.name ?? say.jobs}>{group.talks.map(row)}</List>
							</section>
						),
				)
			)}
		</nav>
	);
});
