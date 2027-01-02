import type { Notice, SpaceId, Work } from "@vera/client";
import { Icon, plural, useFormats, useWords, words } from "@vera/ui";
import { useContext } from "react";
import { LiveContext } from "./context";
import look from "./Work.module.css";

const all = words({
	it: {
		/** Where model accounts are looked after, as the sentences below name it. */
		models: "Impostazioni, Modelli e account",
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
		gone: "non c'è più.",
		fellEnded: (model: string) => `L'accesso di ${model} è scaduto`,
		fellLimited: (model: string) => `${model} ha raggiunto il limite`,
		fellLimitedUntil: (model: string, time: string) => `${model} ha raggiunto il limite, che riparte il ${time}`,
		fellRemoved: (model: string) => `L'account di ${model} è stato scollegato`,
		fellOff: (model: string) => `${model} è spento`,
		fellGone: (model: string) => `${model} non c'è più`,
		fellSilent: (model: string) => `${model} non risponde`,
		goesOn: (model: string) => `continua ${model}`,
		paidByUse: "Si paga a consumo.",
		back: (model: string) => `${model} risponde di nuovo.`,
		tooLarge: "Qualcosa di troppo grande è stato lasciato fuori.",
		committed: "Le modifiche sono sul ramo",
		upTo: "fino a",
		unchecked: "Il lavoro è fermato: parte della cartella non si è potuta controllare. Guarda lì prima di usare git.",
		replaced: "al suo posto c'è un'altra cartella",
		tooDeep: "troppo in profondità",
		notShared: "Il computer non condivide questa cartella: non è stato fatto nulla.",
		toolsMissing: "Vera non dà ancora questi strumenti, e l'agente lavora senza:",
		connected: "Si è collegato a:",
		sent: "inviati",
		received: "ricevuti",
		tooManyAsks: "Troppe richieste di collegamento aspettano risposta: rifiutato senza chiedere",
		askedAgain: "In questo turno è già stato chiesto troppe volte: rifiutato senza chiedere",
		tooManyPlaces: "Il lavoro ha provato troppi indirizzi: rifiutato",
		moreRunsLater: plural({
			one: "C'è anche {n} altro file da controllare, non elencato.",
			other: "Ci sono anche {n} altri file da controllare, non elencati.",
		}),
		jobStopped: "Lavoro fermato: lo strumento",
		wroteElsewhere: "ha scritto in un posto diverso da quello atteso:",
		diskFull: "Il disco del computer è pieno: libera spazio, poi invia di nuovo.",
		noAccount:
			"Non hai ancora un account per i modelli: le tue parole aspettano. Collegane uno in Impostazioni, Modelli e account.",
		askPlan:
			"Il team non può ancora pagare questo lavoro: le tue parole aspettano. Per usare il tuo abbonamento personale, di' di sì in Impostazioni, Modelli e account.",
		theirAccount: "Chi ha avviato il lavoro deve sistemare il suo account per i modelli.",
		account: "Il tuo account",
		ended: "non è più valido.",
		reconnect: "Collegalo di nuovo in Impostazioni, Modelli e account.",
		limited: "ha raggiunto il limite del piano.",
		limitedUntil: "ha raggiunto il limite del piano fino a",
		wait: "Aspetta, oppure collega un altro account in Impostazioni, Modelli e account.",
		removed: "è stato rimosso.",
		off: "è di un fornitore che chi gestisce il server ha spento.",
		another: "Collega un altro account in Impostazioni, Modelli e account.",
		unreachable: "non risponde, e non si sa quali modelli abbia.",
		later: "Riprova tra poco, oppure usa un altro account da Impostazioni, Modelli e account.",
		// The switch is named as the page of the models names it.
		reconnectOr: "Collegalo di nuovo, oppure",
		waitOr: "Aspetta, oppure",
		anotherOr: "Collega un altro account, oppure",
		laterOr: "Riprova tra poco, oppure",
		goOnPaid: "attiva «Se i piani finiscono, continua con gli account a consumo» in Impostazioni, Modelli e account.",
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
		models: "Settings, Models and accounts",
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
		gone: "is not there any more.",
		fellEnded: (model: string) => `The sign-in of ${model} has ended`,
		fellLimited: (model: string) => `${model} has reached its limit`,
		fellLimitedUntil: (model: string, time: string) => `${model} has reached its limit, which starts again ${time}`,
		fellRemoved: (model: string) => `The account of ${model} was disconnected`,
		fellOff: (model: string) => `${model} is switched off`,
		fellGone: (model: string) => `${model} is not there any more`,
		fellSilent: (model: string) => `${model} does not answer`,
		goesOn: (model: string) => `${model} goes on`,
		paidByUse: "Paid by use.",
		back: (model: string) => `${model} answers again.`,
		tooLarge: "Something too large was left out.",
		committed: "The changes are on the branch",
		upTo: "up to",
		unchecked: "The work is stopped: part of the folder could not be checked. Look there before using git.",
		replaced: "another folder is at its place",
		tooDeep: "too deep",
		notShared: "The computer does not share this folder: nothing was done.",
		toolsMissing: "Vera does not give these tools yet, and the agent works without them:",
		connected: "It connected to:",
		sent: "sent",
		received: "received",
		tooManyAsks: "Too many connections already wait for an answer: refused without asking",
		askedAgain: "Asked too many times in this turn: refused without asking",
		tooManyPlaces: "The work tried too many addresses: refused",
		moreRunsLater: plural({
			one: "There is also {n} more file to look at, not listed.",
			other: "There are also {n} more files to look at, not listed.",
		}),
		jobStopped: "Work stopped: the tool",
		wroteElsewhere: "wrote somewhere else than expected:",
		diskFull: "The computer's disk is full: free some room, then send again.",
		noAccount:
			"You have no model account connected yet: your words wait. Connect one in Settings, Models and accounts.",
		askPlan:
			"The team cannot pay for this work yet: your words wait. To use your own subscription, say yes in Settings, Models and accounts.",
		theirAccount: "Who started the work has to see to their model account.",
		account: "Your account",
		ended: "is no longer valid.",
		reconnect: "Connect it again in Settings, Models and accounts.",
		limited: "has reached the limit of its plan.",
		limitedUntil: "has reached the limit of its plan until",
		wait: "Wait, or connect another account in Settings, Models and accounts.",
		removed: "was removed.",
		off: "is of a provider that whoever runs the server switched off.",
		another: "Connect another account in Settings, Models and accounts.",
		unreachable: "does not answer, and which models it has is not known.",
		later: "Try again in a moment, or use another account from Settings, Models and accounts.",
		reconnectOr: "Connect it again, or",
		waitOr: "Wait, or",
		anotherOr: "Connect another account, or",
		laterOr: "Try again in a moment, or",
		goOnPaid: "turn on “When plans run out, go on with accounts paid by use” in Settings, Models and accounts.",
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

/** Bytes as a person reads them. */
const size = (bytes: number) =>
	bytes < 1000
		? `${bytes} B`
		: bytes < 1_000_000
			? `${Math.round(bytes / 1000)} kB`
			: `${Math.round(bytes / 1_000_000)} MB`;

type Of<D extends Work["did"]> = Extract<Work, { did: D }>;

/** What the agent or its computer has to say, in one sentence with its values. */
export function NoticeLine({ notice }: { notice: Notice }) {
	const say = useWords(all);
	const format = useFormats();
	const live = useContext(LiveContext);
	// Outside a conversation there is nobody else it could be for.
	const yours = live?.yours !== false;
	/** The sentence, where the place it names is the way there. */
	const there = (sentence: string, team?: SpaceId) => {
		const at = sentence.indexOf(say.models);
		if (!live || at < 0) return sentence;
		return (
			<>
				{sentence.slice(0, at)}
				{/* It goes somewhere, and back returns: a link, though the app has no address for its places. */}
				{/* biome-ignore lint/a11y/useValidAnchor: see above */}
				<a
					href="#models"
					onClick={(event) => {
						event.preventDefault();
						live.openModels(team);
					}}
				>
					{say.models}
				</a>
				{sentence.slice(at + say.models.length)}
			</>
		);
	};
	/** What happened to an account, and what the person can do about it. */
	const account = ({ provider, fault, paid_off }: Extract<Notice, { notice: "account" }>) => {
		// What there is to do without a key that waits for a yes, and what comes before that yes.
		const [happened, todo, or] = ((): [string, string, string] => {
			switch (fault.is) {
				case "ended":
					return [say.ended, say.reconnect, say.reconnectOr];
				case "limited":
					return [
						fault.back_at === null ? say.limited : `${say.limitedUntil} ${format.dateTime(fault.back_at)}.`,
						say.wait,
						say.waitOr,
					];
				case "removed":
					return [say.removed, say.another, say.anotherOr];
				case "off":
					return [say.off, say.another, say.anotherOr];
				case "unreachable":
					return [say.unreachable, say.later, say.laterOr];
				case "gone":
					return [say.gone, say.another, say.anotherOr];
				default:
					fault satisfies never;
					return [say.unreachable, say.later, say.laterOr];
			}
		})();
		return there(`${say.account} ${provider} ${happened} ${paid_off ? `${or} ${say.goOnPaid}` : todo}`);
	};
	/** Which model stopped, why, and which one goes on: one line. */
	const fellBack = ({ from, to, why, paid }: Extract<Notice, { notice: "fell_back" }>) => {
		const happened = ((): string => {
			switch (why?.is) {
				case "ended":
					return say.fellEnded(from);
				case "limited":
					return why.back_at === null
						? say.fellLimited(from)
						: say.fellLimitedUntil(from, format.dateTime(why.back_at));
				case "removed":
					return say.fellRemoved(from);
				case "off":
					return say.fellOff(from);
				case "gone":
					return say.fellGone(from);
				case "unreachable":
				case undefined:
					return say.fellSilent(from);
				default:
					why satisfies never;
					return say.fellSilent(from);
			}
		})();
		return `${happened}: ${say.goesOn(to)}.${paid ? ` ${say.paidByUse}` : ""}`;
	};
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
				return fellBack(notice);
			case "back":
				return say.back(notice.to);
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
			case "connected":
				return (
					<>
						{say.connected}
						<ul>
							{notice.to.map((one) => (
								<li key={`${one.host}:${one.port}`}>
									<code>{`${one.host}:${one.port}`}</code>
									{`: ${size(one.sent)} ${say.sent}, ${size(one.received)} ${say.received}`}
								</li>
							))}
						</ul>
					</>
				);
			case "too_many_places":
				return `${say.tooManyPlaces}: ${notice.to}.`;
			case "more_runs_later":
				return say.moreRunsLater(notice.more);
			case "too_many_asks":
				return `${notice.again ? say.askedAgain : say.tooManyAsks}: ${notice.to}.`;
			case "not_shared":
				return `${say.notShared} ${notice.folder}`;
			case "tools_missing":
				return `${say.toolsMissing} ${notice.tools.join(", ")}.`;
			case "job_stopped":
				return `${say.jobStopped} ${notice.tool} ${say.wroteElsewhere} ${notice.wrote}`;
			case "disk_full":
				return say.diskFull;
			case "no_account":
				return yours ? there(say.noAccount) : say.theirAccount;
			case "ask_plan":
				return yours ? there(say.askPlan, notice.space) : say.theirAccount;
			case "account":
				return yours ? account(notice) : say.theirAccount;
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
		notice.notice === "disk_full" ||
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
			{cost && <p className={look.cost}>{[work.model?.split("/").at(-1), cost].filter(Boolean).join(", ")}</p>}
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
