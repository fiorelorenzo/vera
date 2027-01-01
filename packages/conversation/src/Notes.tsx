import type { Notice, Work } from "@vera/client";
import { Icon, plural, useFormats, useWords, words } from "@vera/ui";
import look from "./Work.module.css";

const all = words({
	it: {
		gaveUp: plural({
			one: "Il lavoro si è interrotto {n} volta senza nulla di nuovo ed è stato lasciato lì.",
			other: "Il lavoro si è interrotto {n} volte di fila senza nulla di nuovo ed è stato lasciato lì.",
		}),
		notResumed: "Il lavoro interrotto non si può riprendere:",
		tries: plural({ one: "dopo {n} tentativo", other: "dopo {n} tentativi" }),
		notDelivered: "Le parole non sono arrivate all'agente",
		held: "Sono in attesa: inviale di nuovo o ritirale.",
		failedNotice: "Non è stato possibile farlo:",
		skipped: "Qualcosa detto dal computer non si è potuto conservare: nella conversazione manca.",
		retrying: "Il modello non risponde e viene riprovato:",
		fellBack: "Ora risponde il modello di riserva",
		tooLarge: "Qualcosa di troppo grande è stato lasciato fuori.",
		committed: "Le modifiche sono sul ramo",
		upTo: "fino a",
		unchecked: "Il lavoro è fermato: parte della cartella non si è potuta controllare. Guarda lì prima di usare git.",
		replaced: "al suo posto c'è un'altra cartella",
		tooDeep: "troppo in profondità",
		toolsMissing: "Vera non dà ancora questi strumenti, e l'agente lavora senza:",
		jobStopped: "Lavoro fermato: lo strumento",
		wroteElsewhere: "ha scritto in un posto diverso da quello atteso:",
		newer: "Qui c'è qualcosa che questa versione di Vera non sa mostrare. Aggiorna l'app.",
		stop: "Lavoro fermato",
		stoppedAt: "alle",
		runsLater:
			"Controlla prima di usare il risultato: il lavoro ha cambiato file che possono essere eseguiti più tardi.",
		changed: "modificato",
		aside: "spostato come",
		turnFailed: "Non riuscito",
		turnFailedBare: "Il lavoro non è riuscito.",
		subscription: "nel tuo abbonamento",
		under: "meno di",
	},
	en: {
		gaveUp: plural({
			one: "The work was cut off {n} time with nothing new and was left there.",
			other: "The work was cut off {n} times in a row with nothing new and was left there.",
		}),
		notResumed: "The work that was cut off cannot be taken up again:",
		tries: plural({ one: "after {n} try", other: "after {n} tries" }),
		notDelivered: "The words did not reach the agent",
		held: "They are waiting: send them again or take them back.",
		failedNotice: "It could not be done:",
		skipped: "Something the computer said could not be kept: the conversation lacks it.",
		retrying: "The model did not answer and is tried again:",
		fellBack: "The reserve model answers now",
		tooLarge: "Something too large was left out.",
		committed: "The changes are on the branch",
		upTo: "up to",
		unchecked: "The work is stopped: part of the folder could not be checked. Look there before using git.",
		replaced: "another folder is at its place",
		tooDeep: "too deep",
		toolsMissing: "Vera does not give these tools yet, and the agent works without them:",
		jobStopped: "Work stopped: the tool",
		wroteElsewhere: "wrote somewhere else than expected:",
		newer: "There is something here that this version of Vera cannot show. Update the app.",
		stop: "Work stopped",
		stoppedAt: "at",
		runsLater: "Look before using the result: the work changed files that may be run later.",
		changed: "changed",
		aside: "moved to",
		turnFailed: "Failed",
		turnFailedBare: "The work failed.",
		subscription: "on your subscription",
		under: "under",
	},
});

type Of<D extends Work["did"]> = Extract<Work, { did: D }>;

/** What the agent or its computer has to say, in one sentence with its values. */
export function NoticeLine({ notice }: { notice: Notice }) {
	const say = useWords(all);
	const text = (): React.ReactNode => {
		switch (notice.notice) {
			case "gave_up":
				return say.gaveUp(notice.tries);
			case "not_resumed":
				return `${say.notResumed} ${notice.why}`;
			case "not_delivered":
				return `${say.notDelivered} ${say.tries(notice.tries)}: ${notice.why}. ${say.held}`;
			case "failed":
				return `${say.failedNotice} ${notice.why}`;
			case "skipped":
				return say.skipped;
			case "retrying":
				return `${say.retrying} ${notice.why}`;
			case "fell_back":
				return `${say.fellBack} ${notice.to}.`;
			case "said":
				return notice.text;
			case "too_large":
				return say.tooLarge;
			case "committed":
				return `${say.committed} ${notice.branch}, ${say.upTo} ${notice.commit.slice(0, 12)}.`;
			case "unchecked":
				return (
					<>
						{say.unchecked}
						<ul>
							{notice.places.map((place) => (
								<li key={place.path}>
									<code>{place.path}</code>
									{": "}
									{place.why.why === "replaced"
										? say.replaced
										: place.why.why === "too_deep"
											? say.tooDeep
											: place.why.error}
								</li>
							))}
						</ul>
					</>
				);
			case "tools_missing":
				return `${say.toolsMissing} ${notice.tools.join(", ")}.`;
			case "job_stopped":
				return `${say.jobStopped} ${notice.tool} ${say.wroteElsewhere} ${notice.wrote}`;
			case "unknown":
				return say.newer;
			default:
				notice satisfies never;
				return say.newer;
		}
	};
	const bad =
		notice.notice === "gave_up" ||
		notice.notice === "not_resumed" ||
		notice.notice === "not_delivered" ||
		notice.notice === "failed" ||
		notice.notice === "unchecked" ||
		notice.notice === "job_stopped" ||
		(notice.notice === "said" && notice.error);
	return (
		<div className={look.note} data-bad={bad || undefined} data-notice={notice.notice}>
			{bad && <Icon name="warning" />}
			<div>{text()}</div>
		</div>
	);
}

export function StopLine({ work }: { work: Of<"stop"> }) {
	const say = useWords(all);
	const format = useFormats();
	return (
		<div className={look.note}>
			<Icon name="stop" />
			<div>{`${say.stop} ${say.stoppedAt} ${format.time(work.at)}.`}</div>
		</div>
	);
}

/** The end of a turn: why when it failed, and quietly what it cost. A subscription is never money. */
export function TurnLine({ work }: { work: Of<"turn"> }) {
	const say = useWords(all);
	const format = useFormats();
	const dollars = work.usage.cost_micros / 1_000_000;
	const cost =
		work.paid === "account"
			? say.subscription
			: work.paid === "key"
				? dollars > 0 && dollars < 0.01
					? `${say.under} ${format.money(0.01, "USD")}`
					: format.money(dollars, "USD")
				: undefined;
	return (
		<>
			{work.ending === "failed" && (
				<div className={look.note} data-bad="">
					<Icon name="warning" />
					<div>{work.error ? `${say.turnFailed}: ${work.error}` : say.turnFailedBare}</div>
				</div>
			)}
			{(work.model || cost) && (
				<p className={look.cost}>{[work.model?.split("/").at(-1), cost].filter(Boolean).join(", ")}</p>
			)}
		</>
	);
}

/** Files that may run later and were changed by the work: to be looked at before the result is accepted. */
export function RunsLater({ work }: { work: Of<"runs_later"> }) {
	const say = useWords(all);
	const format = useFormats();
	return (
		<section className={look.later} aria-label={say.runsLater}>
			<p>
				<Icon name="warning" />
				{say.runsLater}
			</p>
			<ul>
				{work.files.map((file) => (
					<li key={`${file.path}\n${file.aside}`}>
						<code>{file.path}</code>
						<small>
							{say.changed} {format.dateTime(file.at * 1000)}
							{file.aside && `, ${say.aside} ${file.aside}`}
						</small>
					</li>
				))}
			</ul>
		</section>
	);
}

export function Unknown() {
	const say = useWords(all);
	return (
		<div className={look.note}>
			<Icon name="warning" />
			<div>{say.newer}</div>
		</div>
	);
}
