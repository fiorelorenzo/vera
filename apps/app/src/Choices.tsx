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
	Icon,
	IconButton,
	Menu,
	type MenuItem,
	Notice,
	Skeleton,
	Switch,
	useFormats,
	useWaiting,
	useWords,
	Waiting,
	words,
} from "@vera/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import look from "./Choices.module.css";
import { failureOf, failures } from "./failures";
import { Mark } from "./Mark";

/** The most places one chain takes, as the server holds it. */
const LONGEST_CHAIN = 4;

const all = words({
	it: {
		title: "Scelta dei modelli",
		profile: "Profilo",
		fast: "Veloce",
		fastMeans: "Risposte rapide, costo basso",
		balanced: "Equilibrato",
		balancedMeans: "Il modello giusto per ogni lavoro",
		best: "Migliore",
		bestMeans: "La qualità più alta",
		low: "Costo basso",
		medium: "Costo medio",
		high: "Costo alto",
		each: "Per ogni lavoro",
		custom: "Per ogni lavoro, personalizzato",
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
		add: "Aggiungi una riserva per",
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
		whose: "Scelta per",
		everyone: "Tutti gli agenti",
		asEveryone: "Come per tutti gli agenti",
		loading: "Chiedo agli account quali modelli hanno",
		saving: "Salvo la scelta",
		retry: "Riprova",
		unlisted: "Un account non dice quali modelli ha.",
		/* The line of a job that stops without it says these words too. */
		goesOn: "Se i piani finiscono, continua con gli account a consumo",
		goesOnMeans: "Vale per tutti i lavori e tutti gli agenti. Quegli account si pagano per quello che usi.",
		saved: "Scelta salvata.",
	},
	en: {
		title: "Choice of models",
		profile: "Profile",
		fast: "Fast",
		fastMeans: "Quick answers, low cost",
		balanced: "Balanced",
		balancedMeans: "The right model for each kind of work",
		best: "Best",
		bestMeans: "The highest quality",
		low: "Low cost",
		medium: "Medium cost",
		high: "High cost",
		each: "For each kind of work",
		custom: "For each kind of work, made your own",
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
		add: "Add a reserve for",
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
		whose: "Choice for",
		everyone: "All agents",
		asEveryone: "As for all agents",
		loading: "Asking your accounts which models they have",
		saving: "Saving your choice",
		retry: "Retry",
		unlisted: "An account does not say which models it has.",
		goesOn: "When plans run out, go on with accounts paid by use",
		goesOnMeans: "For all work and all agents. Those accounts are paid for what you use.",
		saved: "Choice saved.",
	},
});

const PROFILES: readonly { id: ModelProfile; cost: number }[] = [
	{ id: "fast", cost: 1 },
	{ id: "balanced", cost: 2 },
	{ id: "best", cost: 3 },
];

const KINDS: readonly ModelKind[] = ["chat", "complex", "simple", "reviewer", "check"];

const key = (pick: ModelPick) => `${pick.account} ${pick.model}`;

/** Which models do each kind of work: three profiles, and under them each kind with its chain, changed by hand one
 * model at a time. */
export function Choices({
	agents,
	connected,
	changed,
}: {
	agents: readonly Agent[];
	/** Whether the person has an account at all. */
	connected: boolean;
	/** What of the accounts the chains depend on: read again when it changes. */
	changed: string;
}) {
	const say = useWords(all);
	const said = useWords(failures);
	const [agent, setAgent] = useState<AgentId | null>(null);
	const [shown, setShown] = useState<ModelChoices>();
	const [problem, setProblem] = useState<Failure>();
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

	// With no account there is nothing to choose among: the page says to connect one.
	if (!connected) return null;

	const save = (choice: ModelChoice) => {
		if (shown) setShown({ ...shown, choice });
		void read(() => setModelChoice(agent, choice)).then((ok) => {
			if (ok) announce(say.saved);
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
	const named = agents.find((a) => a.id === agent)?.name;

	return (
		<section aria-labelledby="choices" className={look.choices}>
			<h3 id="choices" className="unseen">
				{say.title}
			</h3>
			{agents.length > 0 && (
				<div className={look.whose}>
					<Menu
						label={say.whose}
						items={[
							{ id: "", label: say.everyone, checked: agent === null, onSelect: () => setAgent(null) },
							...agents.map((a) => ({
								id: a.id,
								label: a.name,
								checked: a.id === agent,
								onSelect: () => setAgent(a.id),
							})),
						]}
						trigger={(button) => (
							<button
								{...button}
								type="button"
								className={look.chip}
								aria-label={`${say.whose}: ${named ?? say.everyone}`}
							>
								{named ?? say.everyone}
								<Icon name="chevron" />
							</button>
						)}
					/>
					{agent && shown?.own && <IconButton icon="undo" label={say.asEveryone} onClick={everyone} />}
				</div>
			)}
			{problem && (
				<Notice tone="warning" action={{ label: say.retry, onAct: () => void read(() => modelChoices(agent)) }}>
					{said[problem]}
				</Notice>
			)}
			{!shown ? (
				reading && (
					<Skeleton
						of="rows"
						label={say.loading}
						long={{ action: { label: say.retry, onAct: () => void read(() => modelChoices(agent)) } }}
					/>
				)
			) : (
				<>
					<fieldset className={look.presets}>
						<legend className="unseen">{say.profile}</legend>
						{PROFILES.map(({ id, cost }) => (
							<button
								key={id}
								type="button"
								aria-pressed={!custom && shown.choice.profile === id}
								onClick={() => save({ profile: id, chains: {} })}
							>
								<b>{say[id]}</b>
								<span>{say[`${id}Means`]}</span>
								<i role="img" aria-label={[say.low, say.medium, say.high][cost - 1]}>
									{[1, 2, 3].map((n) => (
										<u key={n} data-on={n <= cost || undefined} />
									))}
								</i>
							</button>
						))}
					</fieldset>
					{/* The person's own, not one agent's: shown with their own choice. */}
					{!agent && shown.paid_goes_on !== null && (
						<div className={look.paid}>
							<Switch label={say.goesOn} detail={say.goesOnMeans} checked={shown.paid_goes_on} onChange={goOn} />
							{slow && <Waiting>{say.saving}</Waiting>}
						</div>
					)}
					<h3>{custom ? say.custom : say.each}</h3>
					<p className={look.quiet}>{say.next}</p>
					{shown.unlisted && (
						<Notice tone="warning" action={{ label: say.retry, onAct: () => void read(() => modelChoices(agent)) }}>
							{say.unlisted}
						</Notice>
					)}
					<div className={look.rows}>
						{KINDS.map((kind) => (
							<Row
								key={kind}
								kind={kind}
								chain={shown.rows.find((row) => row.kind === kind)?.chain ?? []}
								offered={shown.offered}
								onChange={(chain, chosen) =>
									save({ ...shown.choice, chains: { ...shown.choice.chains, [kind]: made(kind, chain, chosen) } })
								}
							/>
						))}
					</div>
				</>
			)}
		</section>
	);
}

/** One kind of work and its chain: each place changed or taken away, and a reserve added at its end. */
function Row({
	kind,
	chain,
	offered,
	onChange,
}: {
	kind: ModelKind;
	chain: readonly ModelShown[];
	offered: readonly ModelShown[];
	/** With the model the person just chose, when they chose one. */
	onChange(chain: ModelPick[], chosen?: ModelPick): void;
}) {
	const say = useWords(all);
	const format = useFormats();
	const picks = chain.map((one) => one.pick);
	const free = offered.filter((one) => !picks.some((pick) => key(pick) === key(one.pick)));
	const art = (one: ModelShown) => <Mark provider={one.provider} name={one.name} />;
	const detail = (one: ModelShown) =>
		[one.account, one.by_use ? say.byUse : undefined].filter(Boolean).join(", ") || undefined;
	/** The other models a place can take. */
	const others = (take: (pick: ModelPick) => ModelPick[]): MenuItem[] =>
		free.map((one) => {
			const more = detail(one);
			return {
				id: key(one.pick),
				label: one.name,
				...(more ? { detail: more } : {}),
				art: art(one),
				onSelect: () => onChange(take(one.pick), one.pick),
			};
		});
	/** How a place stands, when it cannot answer now. */
	const stands = (one: ModelShown) => {
		if (one.state === "ready") return undefined;
		if (one.state === "limited") {
			return one.back_at === null ? say.limited : `${say.until} ${format.time(one.back_at)}`;
		}
		return say[one.state];
	};

	return (
		<div className={look.row}>
			<span>
				<b>{say[kind]}</b>
				<small>{say[`${kind}Means`]}</small>
			</span>
			<fieldset className={look.chain}>
				<legend className="unseen">{say[kind]}</legend>
				{chain.length === 0 && <span className={look.quiet}>{say.none}</span>}
				{chain.map((one, at) => {
					const place = at === 0 ? say.first : `${say.reserve} ${at}`;
					const state = stands(one);
					const moved: MenuItem[] = [];
					if (at > 0) {
						moved.push(
							{
								id: "sooner",
								label: say.sooner,
								art: <Icon name="send" />,
								onSelect: () =>
									onChange(
										[...picks.slice(0, at - 1), one.pick, ...picks.slice(at - 1, at), ...picks.slice(at + 1)],
										one.pick,
									),
							},
							{
								id: "drop",
								label: say.drop,
								art: <Icon name="trash" />,
								onSelect: () => onChange(picks.toSpliced(at, 1)),
							},
						);
					}
					const more = [one.account, state].filter(Boolean).join(", ");
					return (
						<span key={key(one.pick)} className={look.link}>
							<Menu
								label={`${say[kind]}, ${place}`}
								items={[...others((pick) => picks.with(at, pick)), ...moved]}
								trigger={(button) => (
									<button
										{...button}
										type="button"
										className={look.chip}
										data-reserve={at > 0 || undefined}
										data-state={one.state}
										aria-label={`${say[kind]}, ${place}: ${one.name}${more ? `, ${more}` : ""}`}
									>
										{art(one)}
										<span className={look.words}>
											{/* A space between the two, or they are read as one word. */}
											{one.name} {more && <small>{more}</small>}
										</span>
									</button>
								)}
							/>
						</span>
					);
				})}
				{chain.length > 0 && chain.length < LONGEST_CHAIN && free.length > 0 && (
					<Menu
						label={`${say.add} ${say[kind]}`}
						items={others((pick) => [...picks, pick])}
						trigger={(button) => (
							<button {...button} type="button" className={look.add} aria-label={`${say.add} ${say[kind]}`}>
								<Icon name="plus" />
							</button>
						)}
					/>
				)}
			</fieldset>
		</div>
	);
}
