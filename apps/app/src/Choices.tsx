import {
	type Agent,
	type AgentId,
	type Failure,
	forgetModelChoice,
	type ModelChoice,
	type ModelChoices,
	type ModelKind,
	type ModelPick,
	type ModelProfile,
	type ModelShown,
	modelChoices,
	setModelChoice,
	setPaidGoesOn,
} from "@vera/client";
import {
	announce,
	Button,
	ChoiceCards,
	Fold,
	Notice,
	Segmented,
	Skeleton,
	Switch,
	useFormats,
	useWaiting,
	useWords,
	Waiting,
	words,
} from "@vera/ui";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import look from "./Choices.module.css";
import { failureOf, failures } from "./failures";
import { Mark } from "./Mark";
import type { Thing } from "./Settings";

/** The most places one chain takes, as the server holds it. */
const LONGEST_CHAIN = 4;

const all = words({
	it: {
		title: "Veloce o migliore",
		fast: "Veloce",
		fastMeans: "Risponde prima e consuma meno",
		balanced: "Equilibrato",
		balancedMeans: "Cambia modello secondo il lavoro",
		best: "Migliore",
		bestMeans: "Più accurato, consuma di più",
		each: "Scegli per ogni lavoro",
		now: "Ora:",
		custom: "le tue scelte",
		model: "Modello",
		reserves: "Riserve",
		other: "Altro",
		otherMeans: "A consumo, abbonamento nei team",
		paidMeans: "A consumo",
		teamsMeans: "Abbonamento nei team",
		next: "Se il primo non può rispondere, continua con il successivo.",
		chat: "Conversazione",
		chatMeans: "Le risposte in chat",
		complex: "Lavori complessi",
		complexMeans: "Sviluppo e analisi",
		simple: "Lavori semplici",
		simpleMeans: "Titoli e riassunti",
		reviewer: "Revisore",
		reviewerMeans: "Controlla il lavoro, quando è attivo",
		check: "Controllo dei permessi",
		checkMeans: "Chi controlla in Auto e Yolo",
		first: "principale",
		reserve: "riserva",
		add: "Aggiungi una riserva",
		sooner: "Usa prima",
		drop: "Rimuovi",
		none: "Nessun modello",
		until: "limite fino alle",
		limited: "limite raggiunto",
		expired: "accesso scaduto",
		off: "spento",
		gone: "non c'è più",
		removed: "account scollegato",
		byUse: "a consumo",
		whose: "Per chi",
		everyone: "Tutti",
		asEveryone: "Come per tutti gli agenti",
		loading: "Chiedo agli account quali modelli hanno",
		saving: "Salvo la scelta",
		retry: "Riprova",
		unlisted: "Un account non dice quali modelli ha.",
		/* The line of a job that stops without it says these words too. */
		goesOn: "Se i piani finiscono, continua con gli account a consumo",
		goesOnMeans: "Vale per tutti i lavori e tutti gli agenti. Quegli account si pagano per quello che usi.",
		saved: "Salvato",
	},
	en: {
		title: "Fast or better",
		fast: "Fast",
		fastMeans: "Answers sooner and uses less",
		balanced: "Balanced",
		balancedMeans: "Changes model with the kind of work",
		best: "Best",
		bestMeans: "More careful, uses more",
		each: "Choose for each kind of work",
		now: "Now:",
		custom: "your own choices",
		model: "Model",
		reserves: "Reserves",
		other: "More",
		otherMeans: "Paid by use, your subscription in teams",
		paidMeans: "Paid by use",
		teamsMeans: "Your subscription in teams",
		next: "If the first cannot answer, the next one goes on.",
		chat: "Conversation",
		chatMeans: "The answers in chat",
		complex: "Complex work",
		complexMeans: "Development and analysis",
		simple: "Simple work",
		simpleMeans: "Titles and summaries",
		reviewer: "Reviewer",
		reviewerMeans: "Checks the work, when it is on",
		check: "Permission check",
		checkMeans: "Who checks in Auto and Yolo",
		first: "first choice",
		reserve: "reserve",
		add: "Add a reserve",
		sooner: "Use sooner",
		drop: "Remove",
		none: "No model",
		until: "limit until",
		limited: "limit reached",
		expired: "sign-in expired",
		off: "switched off",
		gone: "not there any more",
		removed: "account disconnected",
		byUse: "paid by use",
		whose: "For whom",
		everyone: "Everyone",
		asEveryone: "As for all agents",
		loading: "Asking your accounts which models they have",
		saving: "Saving your choice",
		retry: "Retry",
		unlisted: "An account does not say which models it has.",
		goesOn: "When plans run out, go on with accounts paid by use",
		goesOnMeans: "For all work and all agents. Those accounts are paid for what you use.",
		saved: "Saved",
	},
});

const PROFILES: readonly ModelProfile[] = ["fast", "balanced", "best"];

const KINDS: readonly ModelKind[] = ["chat", "complex", "simple", "reviewer", "check"];

const key = (pick: ModelPick) => `${pick.account} ${pick.model}`;

/** How fast or how good, and under a fold each kind of work with its model and reserves. Last, what is decided once:
 * going on paying by use, and what is shared with teams. */
export function Choices({
	agents,
	connected,
	changed,
	sought,
	teams,
}: {
	agents: readonly Agent[];
	/** Whether the person has an account at all. */
	connected: boolean;
	/** What of the accounts the chains depend on: read again when it changes. */
	changed: string;
	/** What was searched for, or sent to: the fold that holds it is open. */
	sought: Thing | undefined;
	/** The yes for each team, when there is one. */
	teams: ReactNode;
}) {
	const say = useWords(all);
	const said = useWords(failures);
	const [agent, setAgent] = useState<AgentId | null>(null);
	const [shown, setShown] = useState<ModelChoices>();
	const [problem, setProblem] = useState<Failure>();
	const [each, setEach] = useState(sought === "kinds");
	const [other, setOther] = useState(sought === "paid" || sought === "teams");
	useEffect(() => {
		if (sought === "kinds") setEach(true);
		if (sought === "paid" || sought === "teams") setOther(true);
	}, [sought]);
	/** The kind of work that is open, and the one just saved. */
	const [open, setOpen] = useState<ModelKind>();
	const [saved, setSaved] = useState<ModelKind>();
	// An answer that comes after a later question says nothing any more.
	const latest = useRef(0);

	const read = useCallback((asking: () => Promise<ModelChoices>) => {
		const asked = ++latest.current;
		setProblem(undefined);
		return asking().then(
			(choices) => {
				if (asked === latest.current) setShown(choices);
				return true;
			},
			(error) => {
				if (asked === latest.current) setProblem(failureOf(error));
				return false;
			},
		);
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: what changed of the accounts is why it is read again
	useEffect(() => {
		if (connected) void read(() => modelChoices(agent));
	}, [agent, connected, changed, read]);

	const reading = useWaiting(connected && !shown && !problem);
	const [answering, setAnswering] = useState(false);
	const slow = useWaiting(answering);

	const save = (choice: ModelChoice, kind?: ModelKind) => {
		if (shown) setShown({ ...shown, choice });
		setSaved(undefined);
		void read(() => setModelChoice(agent, choice)).then((ok) => {
			if (!ok) return;
			setSaved(kind);
			announce(say.saved);
		});
	};
	// Not shown as said before the server has it: money hangs on it.
	const goOn = (on: boolean) => {
		setAnswering(true);
		void read(() => setPaidGoesOn(on)).then((ok) => {
			setAnswering(false);
			if (ok) announce(say.saved);
		});
	};
	/** The chain to keep of a row changed by hand. A row of the profile may show what is paid by use only because the
	 * person's yes lets it in: saved as theirs it would stay after the yes is taken back, so of those only the one they
	 * chose now is kept. With no yes to give there is no plan to spare, and all is theirs. */
	const made = (kind: ModelKind, chain: ModelPick[], chosen: ModelPick | undefined) => {
		if (!shown || shown.choice.chains[kind] || shown.paid_goes_on === null) return chain;
		const paid = new Set(shown.offered.filter((one) => one.by_use).map((one) => key(one.pick)));
		const theirs = chain.filter((pick) => !paid.has(key(pick)) || (chosen && key(pick) === key(chosen)));
		return theirs.length > 0 ? theirs : chain;
	};
	const custom = !!shown && Object.keys(shown.choice.chains).length > 0;
	const everyone = () => {
		if (!agent) return;
		void read(async () => {
			await forgetModelChoice(agent);
			return modelChoices(agent);
		});
	};
	const again = () => void read(() => modelChoices(agent));
	/* The person's own, not one agent's: shown with their own choice. */
	const paid = connected && !agent && shown?.paid_goes_on != null;

	return (
		<>
			{problem && (
				<Notice tone="warning" action={{ label: say.retry, onAct: again }}>
					{said[problem]}
				</Notice>
			)}
			{connected && !shown && reading && (
				<Skeleton of="rows" label={say.loading} long={{ action: { label: say.retry, onAct: again } }} />
			)}
			{connected && shown && (
				<>
					<section aria-labelledby="choices" className={look.choices} data-setting="speed">
						<h3 id="choices">{say.title}</h3>
						{agents.length > 0 && (
							<div className={look.whose}>
								<Segmented
									label={say.whose}
									options={[{ value: "", label: say.everyone }, ...agents.map((a) => ({ value: a.id, label: a.name }))]}
									value={agent ?? ""}
									onChange={(id) => {
										setSaved(undefined);
										setAgent((id || null) as AgentId | null);
									}}
								/>
								{agent && shown.own && (
									<Button kind="quiet" onClick={everyone}>
										{say.asEveryone}
									</Button>
								)}
							</div>
						)}
						<fieldset className={look.presets}>
							<legend className="unseen">{say.title}</legend>
							{PROFILES.map((id) => (
								<button
									key={id}
									type="button"
									aria-pressed={!custom && shown.choice.profile === id}
									onClick={() => save({ profile: id, chains: {} })}
								>
									<b>{say[id]}</b>
									<span> {say[`${id}Means`]}</span>
								</button>
							))}
						</fieldset>
					</section>
					<div data-setting="kinds">
						<Fold
							title={say.each}
							detail={`${say.now} ${custom ? say.custom : say[shown.choice.profile]}`}
							open={each}
							onToggle={() => setEach(!each)}
						>
							<p className={look.quiet}>{say.next}</p>
							{shown.unlisted && (
								<Notice tone="warning" action={{ label: say.retry, onAct: again }}>
									{say.unlisted}
								</Notice>
							)}
							{KINDS.map((kind) => (
								<Kind
									key={kind}
									kind={kind}
									chain={shown.rows.find((row) => row.kind === kind)?.chain ?? []}
									offered={shown.offered}
									open={open === kind}
									saved={saved === kind}
									onToggle={() => setOpen(open === kind ? undefined : kind)}
									onChange={(chain, chosen) =>
										save(
											{ ...shown.choice, chains: { ...shown.choice.chains, [kind]: made(kind, chain, chosen) } },
											kind,
										)
									}
								/>
							))}
						</Fold>
					</div>
				</>
			)}
			{(paid || teams) && (
				<Fold
					title={say.other}
					detail={paid && teams ? say.otherMeans : paid ? say.paidMeans : say.teamsMeans}
					open={other}
					onToggle={() => setOther(!other)}
				>
					{paid && (
						<div className={look.paid} data-setting="paid">
							<Switch label={say.goesOn} detail={say.goesOnMeans} checked={!!shown?.paid_goes_on} onChange={goOn} />
							{slow && <Waiting>{say.saving}</Waiting>}
						</div>
					)}
					{teams}
				</Fold>
			)}
		</>
	);
}

/** One kind of work: the model that does it, and the ones that take its place when it cannot answer. */
function Kind({
	kind,
	chain,
	offered,
	open,
	saved,
	onToggle,
	onChange,
}: {
	kind: ModelKind;
	chain: readonly ModelShown[];
	offered: readonly ModelShown[];
	open: boolean;
	saved: boolean;
	onToggle(): void;
	/** With the model the person just chose, when they chose one. */
	onChange(chain: ModelPick[], chosen?: ModelPick): void;
}) {
	const say = useWords(all);
	const format = useFormats();
	const [adding, setAdding] = useState(false);
	const picks = chain.map((one) => one.pick);
	const [first, ...reserves] = chain;
	const free = offered.filter((one) => !picks.some((pick) => key(pick) === key(one.pick)));
	/** How a place stands, when it cannot answer now. */
	const stands = (one: ModelShown) => {
		if (one.state === "ready") return undefined;
		if (one.state === "limited") {
			return one.back_at === null ? say.limited : `${say.until} ${format.time(one.back_at)}`;
		}
		return say[one.state];
	};
	const more = (one: ModelShown) =>
		[one.account, one.by_use ? say.byUse : undefined, stands(one)].filter(Boolean).join(", ");
	const option = (one: ModelShown) => {
		const detail = more(one);
		return {
			value: key(one.pick),
			label: one.name,
			...(detail ? { detail } : {}),
			icon: <Mark provider={one.provider} name={one.name} />,
		};
	};
	// In the order they are offered, so that choosing does not move them under the keys.
	const choosable = offered.filter((one) => !reserves.some((reserve) => key(reserve.pick) === key(one.pick)));
	if (first && !choosable.some((one) => key(one.pick) === key(first.pick))) choosable.unshift(first);
	const named = (one: ModelShown, place: string) => {
		const detail = [one.account, stands(one)].filter(Boolean).join(", ");
		return `${say[kind]}, ${place}: ${one.name}${detail ? `, ${detail}` : ""}`;
	};

	return (
		<div className={look.kind} data-kind={kind}>
			<Fold
				title={say[kind]}
				detail={say[`${kind}Means`]}
				end={
					first ? (
						<span data-place data-state={first.state}>
							<span className="unseen">{named(first, say.first)}</span>
							<span aria-hidden="true">{first.name}</span>
						</span>
					) : (
						say.none
					)
				}
				open={open}
				onToggle={onToggle}
				always={
					saved && (
						<p className={look.saved} aria-hidden="true">
							{say.saved}
						</p>
					)
				}
			>
				<ChoiceCards
					label={say.model}
					options={choosable.map(option)}
					value={first && key(first.pick)}
					onChange={(value) => {
						const pick = choosable.find((one) => key(one.pick) === value)?.pick;
						if (pick) onChange(picks.length ? picks.with(0, pick) : [pick], pick);
					}}
				/>
				{reserves.length > 0 && (
					<ul className={look.reserves} aria-label={say.reserves}>
						{reserves.map((one, i) => {
							const at = i + 1;
							const place = `${say.reserve} ${at}`;
							return (
								<li key={key(one.pick)} data-place data-state={one.state}>
									<Mark provider={one.provider} name={one.name} />
									<span>
										<span className="unseen">{named(one, place)}</span>
										<span aria-hidden="true">
											{one.name}
											<small> {[place, more(one)].filter(Boolean).join(", ")}</small>
										</span>
									</span>
									<Button
										kind="quiet"
										aria-label={`${say.sooner}: ${one.name}`}
										onClick={() =>
											onChange(
												[...picks.slice(0, at - 1), one.pick, ...picks.slice(at - 1, at), ...picks.slice(at + 1)],
												one.pick,
											)
										}
									>
										{say.sooner}
									</Button>
									<Button
										kind="quiet"
										aria-label={`${say.drop}: ${one.name}`}
										onClick={() => onChange(picks.toSpliced(at, 1))}
									>
										{say.drop}
									</Button>
								</li>
							);
						})}
					</ul>
				)}
				{chain.length > 0 && chain.length < LONGEST_CHAIN && free.length > 0 && (
					<>
						<Button aria-expanded={adding} onClick={() => setAdding(!adding)}>
							{say.add}
						</Button>
						{adding && (
							<ul className={look.reserves} aria-label={say.add}>
								{free.map((one) => (
									<li key={key(one.pick)}>
										<button
											type="button"
											className={look.offer}
											onClick={() => {
												setAdding(false);
												onChange([...picks, one.pick], one.pick);
											}}
										>
											<Mark provider={one.provider} name={one.name} />
											<span>
												{one.name}
												<small> {more(one)}</small>
											</span>
										</button>
									</li>
								))}
							</ul>
						)}
					</>
				)}
			</Fold>
		</div>
	);
}
