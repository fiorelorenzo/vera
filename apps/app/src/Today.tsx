import type { Agent, ConversationId, Listed, Listing } from "@vera/client";
import { Button, Face, List, plural, Row, useWords, words } from "@vera/ui";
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
		finished: "Finiti oggi",
		done: "Completato",
		unsent: "Non inviati",
		show: "Mostra",
	},
	en: {
		requests: plural({ one: "One request for you", other: "{n} requests for you" }),
		none: "No requests",
		asks: "Waiting for you",
		again: "To pick up again",
		stopped: "Stopped",
		failed: "Failed",
		finished: "Finished today",
		done: "Done",
		unsent: "Not sent",
		show: "Show",
	},
});

/**
 * What waits for the person, over every agent, then what stopped and what finished today. Only what the server knows:
 * nothing is proposed.
 */
export function Today({
	list,
	agents,
	onOpen,
	onUnsent,
}: {
	list: Listing;
	agents: readonly Agent[];
	onOpen(conversation: ConversationId): void;
	/** Shows what was refused with its conversation, where there is no room for it beside. */
	onUnsent(): void;
}) {
	const say = useWords(all);
	const mine = list.conversations.filter((talk) => talk.yours);
	const today = new Date().toDateString();
	const asks = mine.filter((talk) => talk.stands === "asks");
	const again = mine.filter((talk) => talk.stands === "stopped" || talk.stands === "failed");
	const finished = mine.filter((talk) => talk.stands === "done" && new Date(talk.at).toDateString() === today);
	const here = new Set(list.conversations.map((talk) => talk.id));
	const unsent = list.returned.some((returned) => !here.has(returned.conversation));
	const row = (talk: Listed) => {
		const agent = agents.find((one) => one.id === talk.agent) ?? talk.worker;
		const stands = talk.stands as NonNullable<Listed["stands"]>;
		return (
			<Row
				key={talk.id}
				title={talk.title}
				detail={say[stands === "working" ? "done" : stands]}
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
	return (
		<div className={look.today}>
			<div className={look.inside}>
				<h2>{asks.length ? say.requests(asks.length) : say.none}</h2>
				{unsent && (
					<p className={look.unsent}>
						{say.unsent}
						<Button onClick={onUnsent}>{say.show}</Button>
					</p>
				)}
				{asks.length > 0 && <List label={say.asks}>{asks.map(row)}</List>}
				{section(say.again, again)}
				{section(say.finished, finished)}
				{asks.length + again.length + finished.length === 0 && (
					<div className={look.asleep}>
						{agents.map((agent) => (
							<Face key={agent.id} look={agent.look} state="asleep" size="large" />
						))}
					</div>
				)}
			</div>
		</div>
	);
}
