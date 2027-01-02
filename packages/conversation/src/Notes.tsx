import type { Notice, SpaceId, Work } from "@vera/client";
import { Button, Icon, Panel, plural, useFormats, useWaiting, useWords, Waiting, words } from "@vera/ui";
import { useContext, useState } from "react";
import { type Live, LiveContext } from "./context";
import { called, useRestarts } from "./providers";
import { LineCounts } from "./Review";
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
		merged: (branch: string, into: string) => `Le modifiche sono nel progetto: ramo ${branch} unito in ${into}.`,
		notMerged: "Il progetto è rimasto com'era:",
		conflict: "ha modifiche sulle stesse righe. Chiedi all'agente di aggiornare il suo lavoro.",
		dirty: "ci sono modifiche tue che si sarebbero perse.",
		detached: "non è su un ramo.",
		moved: "l'agente ha salvato altro dopo. Guarda di nuovo le modifiche.",
		rewritten: "la sua storia è cambiata da quando il lavoro è cominciato.",
		switched: "è passato a un altro ramo. Guarda di nuovo le modifiche.",
		busy: "hai un'unione (merge) cominciata e non finita.",
		lfs: "usa Git LFS per i file grandi: portale dentro con il tuo git.",
		runs: (program: string) =>
			`il tuo git esegue da sé un programma del progetto (${program}): dopo averlo guardato, unisci con il tuo git.`,
		published: (branch: string) => `Le modifiche sono pubblicate (ramo ${branch}).`,
		openPage: "Apri la pagina",
		fileCount: plural({ one: "{n} file", other: "{n} file" }),
		seeChanges: "Guarda le modifiche",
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
		planOver: (who: string) => `Il piano ${who} è finito`,
		limitOver: (who: string) => `Il limite di ${who} è raggiunto`,
		accessEnded: (who: string) => `L'accesso a ${who} è scaduto`,
		accountRemoved: (who: string) => `L'account ${who} è stato scollegato`,
		providerOff: (who: string) => `${who} è spento da chi gestisce il server`,
		silent: (who: string) => `${who} non risponde`,
		modelGone: (who: string) => `Il modello di ${who} non c'è più`,
		connectAgain: "Collegalo di nuovo: le tue parole aspettano.",
		wordsWait: "Le tue parole aspettano.",
		tryLater: "Riprova tra poco.",
		goOn: "Continua a consumo",
		always: "Fai così ogni volta",
		nothingToDo: "Non devi fare niente.",
		noHour: "Non si sa quando riparte. Scrivi quando vuoi riprovare.",
		dontRestart: "Non ripartire",
		restarting: "Sto ripartendo",
		stillLimited: (tries: number) =>
			`Il limite c'era ancora dopo ${tries} tentativi: non riparte più da solo. Scrivi quando vuoi riprovare.`,
		another: "Scegli un altro modello",
		notDone: "Non è riuscito: riprova.",
		paidNow: (to: string) => `Si continua con ${to}, che si paga a consumo.`,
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
		merged: (branch: string, into: string) => `The changes are in the project: branch ${branch} merged into ${into}.`,
		notMerged: "The project was left as it was:",
		conflict: "it changed the same lines. Ask the agent to update its work.",
		dirty: "you have changes there that would be overwritten.",
		detached: "it isn't on a branch.",
		moved: "the agent saved more since. Look at the changes again.",
		rewritten: "its history changed since the work began.",
		switched: "it is on another branch now. Look at the changes again.",
		busy: "you have a merge under way.",
		lfs: "it keeps large files with Git LFS: merge them with your own git.",
		runs: (program: string) =>
			`your git runs a program of the project on its own (${program}): look at it, then merge with your own git.`,
		published: (branch: string) => `The changes are published (branch ${branch}).`,
		openPage: "Open the page",
		fileCount: plural({ one: "{n} file", other: "{n} files" }),
		seeChanges: "Look at the changes",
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
		planOver: (who: string) => `The ${who} plan is used up`,
		limitOver: (who: string) => `The ${who} limit is reached`,
		accessEnded: (who: string) => `The ${who} sign-in has ended`,
		accountRemoved: (who: string) => `The ${who} account was disconnected`,
		providerOff: (who: string) => `${who} is switched off by whoever runs the server`,
		silent: (who: string) => `${who} does not answer`,
		modelGone: (who: string) => `The ${who} model is not there any more`,
		connectAgain: "Connect it again: your words wait.",
		wordsWait: "Your words wait.",
		tryLater: "Try again in a moment.",
		goOn: "Go on, paid by use",
		always: "Do this every time",
		nothingToDo: "There is nothing you need to do.",
		noHour: "When it restarts is not known. Write when you want to try again.",
		dontRestart: "Do not restart",
		restarting: "Starting again",
		stillLimited: (tries: number) =>
			`The limit was still there after ${tries} tries: it does not restart by itself any more. Write when you want to try again.`,
		another: "Choose another model",
		notDone: "That did not work: try again.",
		paidNow: (to: string) => `Going on with ${to}, which is paid by use.`,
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
			case "merged":
				return say.merged(notice.branch, notice.into);
			case "not_merged": {
				const why = notice.why;
				const said = why.why === "failed" ? why.error : why.why === "runs" ? say.runs(why.error) : say[why.why];
				return `${say.notMerged} ${said}`;
			}
			case "published": {
				const { url } = notice;
				return (
					<>
						{say.published(notice.branch)} {url && <code>{url}</code>}{" "}
						{url && live?.openLink && (
							<Button kind="quiet" onClick={() => live.openLink?.(url)}>
								{say.openPage}
							</Button>
						)}
					</>
				);
			}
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
									{`: ${format.bytes(one.sent)} ${say.sent}, ${format.bytes(one.received)} ${say.received}`}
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
			// The author's own is a card, drawn below.
			case "account":
				return say.theirAccount;
			case "paid_now":
				return say.paidNow(notice.to);
			case "still_limited":
				return say.stillLimited(notice.tries);
			case "unknown":
				return say.newer;
			default:
				notice satisfies never;
				return say.newer;
		}
	};
	if (notice.notice === "account" && yours) return <AccountCard notice={notice} live={live} />;
	const bad =
		notice.notice === "gave_up" ||
		notice.notice === "not_resumed" ||
		notice.notice === "not_delivered" ||
		notice.notice === "failed" ||
		notice.notice === "unchecked" ||
		notice.notice === "not_merged" ||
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

/** What the job changed up to here: the way to look at it. */
export function ChangedLine({ work }: { work: Of<"changed"> }) {
	const say = useWords(all);
	const live = useContext(LiveContext);
	return (
		<div className={look.changed}>
			<Button onClick={live?.openChanges}>
				<span className="unseen">{`${say.seeChanges}: `}</span>
				<LineCounts added={work.added} removed={work.removed} />
				{say.fileCount(work.files)}
			</Button>
		</div>
	);
}

/** An account that cannot answer with nothing to take over: what happened, when it goes on, and what can be done. */
function AccountCard({ notice, live }: { notice: Extract<Notice, { notice: "account" }>; live: Live | null }) {
	const say = useWords(all);
	const restarts = useRestarts();
	const [acting, setActing] = useState<"stop" | "go" | "always">();
	const [failed, setFailed] = useState(false);
	// After a yes for this job, the yes for every time is offered, once.
	const [offered, setOffered] = useState(false);
	const waits = live?.stopped === notice && live.resumesAt !== null;
	// Between the yes and the start, which the computer makes.
	const restarting = useWaiting(offered && waits);
	const { provider, fault, account, by_use, paid_off } = notice;
	const name = called(provider, notice.name || provider);
	const who = account ? `${name} (${account})` : name;
	const [title, body] = ((): [string, string] => {
		switch (fault.is) {
			case "limited":
				return [
					by_use ? say.limitOver(who) : say.planOver(who),
					fault.back_at === null
						? say.noHour
						: waits
							? `${restarts(live?.resumesAt ?? fault.back_at, true)}. ${say.nothingToDo}`
							: `${restarts(fault.back_at)}.`,
				];
			case "ended":
				return [say.accessEnded(who), say.connectAgain];
			case "removed":
				return [say.accountRemoved(who), say.wordsWait];
			case "off":
				return [say.providerOff(who), say.wordsWait];
			case "gone":
				return [say.modelGone(who), say.wordsWait];
			case "unreachable":
				return [say.silent(who), say.tryLater];
			default:
				fault satisfies never;
				return [say.silent(who), say.tryLater];
		}
	})();
	const act = (which: NonNullable<typeof acting>, doing: Promise<void> | undefined, done?: () => void) => {
		setActing(which);
		setFailed(false);
		void doing
			?.then(done)
			.catch(() => setFailed(true))
			.finally(() => setActing(undefined));
	};
	// All quiet: waiting is what is best, and it asks for nothing. What spends money least of all stands out.
	const button = (words: string, onClick: () => void, which?: typeof acting) => (
		<Button kind="quiet" busy={!!which && acting === which} onClick={onClick}>
			{words}
		</Button>
	);
	const open = live?.stopped === notice;
	return (
		<div data-notice="account">
			<Panel
				title={title}
				foot={
					(open || offered) && (
						<>
							{waits && button(say.dontRestart, () => act("stop", live?.actions.stopWaiting()), "stop")}
							{open && button(say.another, () => live?.openModels())}
							{open &&
								paid_off &&
								!offered &&
								button(say.goOn, () => act("go", live?.actions.goOnPaid(false), () => setOffered(true)), "go")}
							{offered &&
								button(
									say.always,
									() => act("always", live?.actions.goOnPaid(true), () => setOffered(false)),
									"always",
								)}
						</>
					)
				}
			>
				<p>{body}</p>
				{restarting && <Waiting>{say.restarting}</Waiting>}
				<p role="status" className={look.note}>
					{failed ? say.notDone : ""}
				</p>
			</Panel>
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
export function TurnLine({ work, stopped }: { work: Of<"turn">; stopped?: boolean }) {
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
			{/* A turn a limit stopped is said by its card, not as a failure with the provider's words. */}
			{work.ending === "failed" && !stopped && (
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
