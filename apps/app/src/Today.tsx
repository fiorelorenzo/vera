import {
	type Agent,
	type Connection,
	type ConversationId,
	type Listed,
	type Listing,
	type ProgramDevice,
	type SpaceId,
	signOutDevice,
	type Unfinished,
	type Upkeep,
	upkeep,
} from "@vera/client";
import { announce, Button, Face, IconButton, List, Notice, plural, Row, useWords, words } from "@vera/ui";
import { Fragment, type ReactNode, useEffect, useState } from "react";
import { Asked } from "./Asked";
import { ComputerQuestion } from "./ComputerQuestion";
import type { Folders } from "./Folder";
import { FACE } from "./Jobs";
import look from "./Today.module.css";

const all = words({
	it: {
		requests: plural({ one: "Una richiesta per te", other: "{n} richieste per te" }),
		none: "Nessuna richiesta",
		asks: "Aspetta te",
		again: "Da riprendere",
		stopped: "Fermato",
		failed: "Non riuscito",
		finished: "Finiti",
		done: "Completato",
		agent: "Agente",
		unsent: "Non inviati",
		show: "Mostra",
		programs: "Programmi entrati",
		entered: "Un programma è entrato e usa Vera a tuo nome",
		mine: "È mio",
		away: "Mandalo via",
		copyFailed: "La copia di oggi dei tuoi dati non è riuscita. Vera riprova da sola.",
		diskLow: "Il disco di questo computer è quasi pieno: Vera può smettere di salvare. Libera spazio.",
	},
	en: {
		requests: plural({ one: "One request for you", other: "{n} requests for you" }),
		none: "No requests",
		asks: "Waiting for you",
		again: "To pick up again",
		stopped: "Stopped",
		failed: "Failed",
		finished: "Finished",
		done: "Done",
		agent: "Agent",
		unsent: "Not sent",
		show: "Show",
		programs: "Programs that got in",
		entered: "A program got in and uses Vera as you",
		mine: "It is mine",
		away: "Send it away",
		copyFailed: "Today's copy of your data did not work. Vera tries again by itself.",
		diskLow: "The disk of this computer is almost full: Vera may stop saving. Free some room.",
	},
});

/** How often what is wrong with this computer is asked again. */
const UPKEEP_MS = 60_000;

/** What the program that keeps this computer's install running found wrong. Nothing on a phone. */
function useUpkeep() {
	const [wrong, setWrong] = useState<Upkeep>();
	useEffect(() => {
		// A phone has no such command.
		const ask = () => void upkeep().then(setWrong, () => {});
		ask();
		const timer = window.setInterval(ask, UPKEEP_MS);
		return () => window.clearInterval(timer);
	}, []);
	return wrong;
}

/** The programs signed in as the person that they have not said are theirs, each with the act that sends it away. */
function Programs({ programs, account }: { programs: readonly ProgramDevice[]; account: string }) {
	const say = useWords(all);
	const key = `vera.programs.${account}`;
	const [mine, setMine] = useState<string[]>([]);
	// Being sent away: the row goes when the server says it is gone, and waits until then.
	const [leaving, setLeaving] = useState<string>();
	const known = [...mine, ...(JSON.parse(localStorage.getItem(key) ?? "[]") as string[])];
	const strangers = programs.filter((program) => !known.includes(program.id));
	const keep = (id: string) => {
		localStorage.setItem(key, JSON.stringify([...known, id]));
		setMine([...mine, id]);
	};
	if (!strangers.length) return null;
	return (
		<List label={say.programs}>
			{strangers.map((program) => (
				<Row
					key={program.id}
					title={program.name}
					detail={say.entered}
					tone="waiting"
					trailing={
						<>
							<IconButton icon="check" label={say.mine} onClick={() => keep(program.id)} />
							<IconButton
								icon="leave"
								label={say.away}
								busy={leaving === program.id}
								onClick={() => {
									setLeaving(program.id);
									const again = () => setLeaving(undefined);
									void signOutDevice(program.id, program.name).then((done) => done || again(), again);
								}}
							/>
						</>
					}
				/>
			))}
		</List>
	);
}

/**
 * What waits for the person, over every agent, then what stopped and what finished today. Only what the server knows:
 * nothing is proposed.
 */
export function Today({
	list,
	agents,
	connection,
	onOpen,
	onUnsent,
	onModels,
	first: setup,
	offer,
	programs = [],
	folders,
	pending = [],
}: {
	list: Listing;
	agents: readonly Agent[];
	connection: Connection;
	onOpen(conversation: ConversationId): void;
	/** Shows what was refused with its conversation, where there is no room for it beside. */
	onUnsent(): void;
	onModels(team?: SpaceId): void;
	/** For a folder an agent proposes, answered here as in its conversation. */
	folders: Folders;
	/** What is still missing before a first answer, and how many of it wait for the person's yes. */
	first?: { requests: number; cards: ReactNode };
	/** What is proposed without asking for anything, under all the rest. */
	offer?: ReactNode;
	/** Signed in as the person and not the app: they are told at once, and stay told until they say. */
	programs?: readonly ProgramDevice[];
	/** What was asked about devices and is not done: the computers of one sent away are asked about here too. */
	pending?: readonly Unfinished[];
}) {
	const say = useWords(all);
	const wrong = useUpkeep();
	const wrongs = [wrong?.disk_low && say.diskLow, wrong?.copy_failed && say.copyFailed].filter(Boolean) as string[];
	const said = wrongs.join(" ");
	useEffect(() => {
		if (said) announce(said);
	}, [said]);
	const mine = list.conversations.filter((talk) => talk.yours);
	const asks = mine.filter((talk) => talk.stands === "asks");
	// What ended and no device of the person has shown yet: once read, it leaves Today.
	// One that waits for its plan has not ended: it goes on by itself.
	const ended = mine.filter((talk) => talk.stands !== "asks" && talk.stands !== "waits" && talk.unseen);
	const again = ended.filter((talk) => talk.unseen?.ending !== "done");
	const finished = ended.filter((talk) => talk.unseen?.ending === "done");
	const here = new Set(list.conversations.map((talk) => talk.id));
	const unsent = list.returned.some((returned) => !here.has(returned.conversation));
	// The card stays with the conversation it is on while that one asks, whatever arrives meanwhile. The one before
	// stays too, to say what became of its request.
	const [held, setHeld] = useState<{ on?: ConversationId; before?: ConversationId }>({});
	const first = asks.find((talk) => talk.id === held.on) ?? asks[0];
	if (first?.id !== held.on) {
		const before = held.on ?? held.before;
		setHeld({ ...(first ? { on: first.id } : {}), ...(before ? { before } : {}) });
	}
	const past = first?.id === held.before ? undefined : list.conversations.find((talk) => talk.id === held.before);
	const asked = (talk: Listed, over: boolean) => (
		<Asked
			key={talk.id}
			talk={talk}
			agent={agents.find((one) => one.id === talk.agent) ?? talk.worker ?? undefined}
			name={say.agent}
			connection={connection}
			over={over}
			onModels={onModels}
			folders={folders}
		/>
	);
	const row = (talk: Listed) => {
		const agent = agents.find((one) => one.id === talk.agent) ?? talk.worker;
		const stands = talk.stands as Exclude<NonNullable<Listed["stands"]>, "waits">;
		return (
			<Row
				key={talk.id}
				title={talk.title || (agent?.name ?? say.agent)}
				detail={say[talk.unseen && stands !== "asks" ? talk.unseen.ending : stands === "working" ? "done" : stands]}
				{...(stands === "asks" ? { tone: "waiting" as const } : {})}
				{...(stands === "failed" ? { tone: "stopped" as const } : {})}
				{...(agent ? { leading: <Face look={agent.look} state={FACE[stands]} name={agent.name} /> } : {})}
				onOpen={() => onOpen(talk.id)}
			/>
		);
	};
	const section = (title: string, talks: readonly Listed[]) =>
		talks.length > 0 && (
			<section>
				<h3>{title}</h3>
				<List label={title}>{talks.map(row)}</List>
			</section>
		);
	const waiting = asks.length + (setup?.requests ?? 0);
	return (
		<div className={look.today}>
			<div className={look.inside}>
				<h2>{waiting ? say.requests(waiting) : say.none}</h2>
				{wrongs.map((wrong) => (
					<Notice key={wrong} tone="warning">
						{wrong}
					</Notice>
				))}
				<ComputerQuestion pending={pending} />
				<Programs programs={programs} account={list.account ?? ""} />
				{unsent && (
					<p className={look.unsent}>
						{say.unsent}
						<Button onClick={onUnsent}>{say.show}</Button>
					</p>
				)}
				{setup?.cards}
				{/* One array, so that a card keeps what it knows when its conversation is no longer the first. */}
				{[
					past && asked(past, true),
					first && (
						<Fragment key="row">
							<List label={say.asks}>{row(first)}</List>
						</Fragment>
					),
					first && asked(first, false),
				]}
				{asks.length > 1 && <List label={say.asks}>{asks.filter((talk) => talk !== first).map(row)}</List>}
				{section(say.again, again)}
				{section(say.finished, finished)}
				{offer}
				{asks.length + again.length + finished.length === 0 && !setup?.cards && (
					<div className={look.resting}>
						{agents.map((agent) => (
							<Face key={agent.id} look={agent.look} size="large" lively />
						))}
					</div>
				)}
			</div>
		</div>
	);
}
