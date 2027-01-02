import {
	type Agent,
	cancelModelSignIn,
	type Failure,
	type ModelAccount,
	type ModelLimit,
	type ModelProvider,
	type ModelUsage,
	type ModelWay,
	modelAccounts,
	modelProviders,
	modelUsage,
	nameModelAccount,
	removeModelAccount,
	resumeModelSignIns,
	type SignInKind,
	type SigningIn,
	type Space,
	type SpaceId,
	setTeamPlan,
	startModelSignIn,
	teamPlans,
	watchModelSignIns,
} from "@vera/client";
import { called, FIRST } from "@vera/conversation";
import {
	announce,
	Button,
	Confirm,
	Field,
	Fold,
	Icon,
	Inline,
	List,
	Notice,
	Progress,
	plural,
	Row,
	Skeleton,
	Switch,
	useFormats,
	useWaiting,
	useWords,
	Waiting,
	words,
} from "@vera/ui";
import { type FormEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Choices } from "./Choices";
import { failureOf, failures } from "./failures";
import { Mark } from "./Mark";
import look from "./Models.module.css";
import type { Thing } from "./Settings";
import { SettingNote, SignIn } from "./SignIns";

const all = words({
	it: {
		connecting: "Collegamenti in corso",
		accounts: "I tuoi account",
		first: "Collega il tuo primo account",
		firstSays: "Gli agenti lavorano con il tuo abbonamento o con una chiave API.",
		haveKey: "Ho una chiave API",
		findOther: "Cerca un altro fornitore",
		another: "Aggiungi un altro account",
		yourPlan: "Abbonamento",
		others: plural({ one: "Un altro", other: "Altri {n}" }),
		find: "Cerca un fornitore",
		loading: "Carico i tuoi account…",
		retry: "Riprova",
		works: "Funziona",
		expired: "Accesso scaduto",
		limited: "Limite raggiunto",
		off: "Spento dall'amministratore",
		signAgain: "Accedi di nuovo",
		key: "Chiave API",
		plan: "Abbonamento",
		byUse: "A consumo",
		since: (date: string) => {
			if (/^\D/.test(date)) return `da ${date}`;
			return /^(8|11)\D/.test(date) ? `dall'${date}` : `dal ${date}`;
		},
		checking: "Controllo quanto resta",
		unread: "Consumo non disponibile",
		used: "usato",
		resetsAt: (time: string) => `riparte alle ${time}`,
		resetsOn: (day: string) => `riparte ${day}`,
		hours: plural({ one: "{n} ora", other: "{n} ore" }),
		days: plural({ one: "{n} giorno", other: "{n} giorni" }),
		/* The limits omp names by words and not by a window of time. */
		named: {
			"Spend cap": "Tetto di spesa",
			Spend: "Spesa",
			Subscription: "Abbonamento",
			"Plan Period": "Periodo del piano",
			"Credit balance": "Credito rimasto",
			"Prepaid credit": "Credito prepagato",
			"Bundled credits": "Crediti inclusi",
			"Overage credits": "Crediti oltre il piano",
			"Daily Quota": "Quota del giorno",
			"Daily free": "Uso gratuito del giorno",
			Monthly: "Mese",
			"Monthly allowance": "Quota del mese",
			"Personal Usage": "Consumo personale",
			"On-demand": "A richiesta",
			"On-Demand Usage": "Consumo a richiesta",
			"Claude Extra Usage": "Consumo extra di Claude",
			"Premium Requests": "Richieste premium",
			Concurrency: "Richieste insieme",
		} as Record<string, string>,
		rename: "Rinomina",
		remove: "Scollega",
		nameLabel: "Nome dell'account",
		nameHelp: "Per distinguere due account dello stesso fornitore. Lascialo vuoto per toglierlo.",
		save: "Salva",
		cancel: "Annulla",
		removeTitle: "Scollegare {name}?",
		removeNow: "Vera cancella l'accesso, e le risposte in corso che lo usano si fermano subito.",
		removeOther: "Poi i tuoi agenti usano il tuo altro account di",
		removeLast: "I lavori che lo usano si fermano finché non colleghi di nuovo",
		removeTeams: "Vale anche nei team dove hai dato il consenso:",
		removeProvider: "L'abbonamento o la chiave restano dal fornitore: se non ti servono, chiudili lì.",
		removed: "Account scollegato.",
		renamed: "Nome salvato.",
		connect: "Collega un altro",
		other: "Altro fornitore",
		apiKey: "Chiave API",
		search: "Cerca un fornitore",
		plans: "Abbonamenti",
		keys: "A consumo",
		keysOnly: "Con una chiave API",
		noneFound: "Nessun fornitore con questo nome.",
		offShort: "Spento dall'amministratore",
		beforeTitle: "Prima di continuare",
		insteadCode: "Qui il browser non riesce a rispondere a Vera, quindi si entra con un codice.",
		go: "Continua",
		started: "Collegamento avviato.",
		starting: "Avvio il collegamento: il fornitore può metterci qualche secondo.",
		riskTitle: "Rischio per il tuo account",
		riskSays: "Il fornitore avverte:",
		accept: "Accetto",
		teams: "Il tuo abbonamento nei team",
		teamsHow:
			"Nelle conversazioni di un team, il tuo agente può usare i tuoi account solo se dici di sì. Rispondono così solo le tue parole, con il tuo abbonamento o la tua chiave.",
		use: "Usa i miei account in",
		useDetail: "Puoi toglierlo quando vuoi: le risposte in corso si fermano.",
		unavailable: "Non si può collegare.",
	},
	en: {
		connecting: "Connections in progress",
		accounts: "Your accounts",
		first: "Connect your first account",
		firstSays: "Agents work with your subscription or an API key.",
		haveKey: "I have an API key",
		findOther: "Find another provider",
		another: "Add another account",
		yourPlan: "Subscription",
		others: plural({ one: "One more", other: "{n} more" }),
		find: "Find a provider",
		loading: "Loading your accounts…",
		retry: "Retry",
		works: "Working",
		expired: "Sign-in expired",
		limited: "Limit reached",
		off: "Switched off by the administrator",
		signAgain: "Sign in again",
		key: "API key",
		plan: "Subscription",
		byUse: "Paid by use",
		since: (date: string) => `since ${date}`,
		checking: "Checking what is left",
		unread: "Usage not available",
		used: "used",
		resetsAt: (time: string) => `starts again at ${time}`,
		resetsOn: (day: string) => `starts again ${day}`,
		hours: plural({ one: "{n} hour", other: "{n} hours" }),
		days: plural({ one: "{n} day", other: "{n} days" }),
		named: {} as Record<string, string>,
		rename: "Rename",
		remove: "Disconnect",
		nameLabel: "Account name",
		nameHelp: "It tells two accounts of one provider apart. Leave it empty to take the name away.",
		save: "Save",
		cancel: "Cancel",
		removeTitle: "Disconnect {name}?",
		removeNow: "Vera deletes the sign-in, and the answers under way that use it stop at once.",
		removeOther: "Your agents then use your other account of",
		removeLast: "Work that uses it stops until you connect again",
		removeTeams: "This holds in the teams where you said yes too:",
		removeProvider: "The subscription or key stays with the provider: if you do not need it, end it there.",
		removed: "Account disconnected.",
		renamed: "Name saved.",
		connect: "Connect another",
		other: "Another provider",
		apiKey: "API key",
		search: "Find a provider",
		plans: "Subscriptions",
		keys: "Paid by use",
		keysOnly: "With an API key",
		noneFound: "No provider has this name.",
		offShort: "Switched off by the administrator",
		beforeTitle: "Before you go on",
		insteadCode: "The browser can't reach Vera here, so you sign in with a code.",
		go: "Continue",
		started: "Connection started.",
		starting: "Starting the connection: the provider can take a few seconds.",
		riskTitle: "Risk to your account",
		riskSays: "The provider warns:",
		accept: "Accept",
		teams: "Your subscription in teams",
		teamsHow:
			"In a team's conversations your agent can use your accounts only if you say yes. Only your words are answered that way, on your subscription or key.",
		use: "Use my accounts in",
		useDetail: "You can take it back at any time: the answers under way stop.",
		unavailable: "It cannot be connected.",
	},
});

/** What a provider's row says of how it is connected. */
const kinds = words<Record<SignInKind, string>>({
	it: {
		key: "si collega con una chiave",
		browser: "accedi dal browser",
		paste: "accedi dal browser",
		device: "con un codice",
		steps: "a domande",
	},
	en: {
		key: "connects with a key",
		browser: "sign in in the browser",
		paste: "sign in in the browser",
		device: "with a code",
		steps: "by questions",
	},
});

/** Why a provider cannot be connected, by its code: one newer than these words says only that it cannot. */
const reasons = words<Record<string, string>>({
	it: {
		disabled: "Spento in omp.",
		own_server: "È un server di modelli che gestisci tu: un server condiviso non lo raggiunge.",
		cloud_credentials: "Vuole le credenziali cloud di una macchina, non un accesso.",
		on_machine: "Gira sul computer stesso: non c'è un account da collegare.",
		needs_address: "Chiede un indirizzo tuo, che per ora non si può collegare.",
		other_program: "Legge l'accesso di un altro programma sul computer.",
		runs_a_program: "Richiede un programma del fornitore sul server.",
		environment: "Legge una variabile del computer dove lavora.",
	},
	en: {
		disabled: "Switched off in omp.",
		own_server: "A model server you run yourself: a shared server cannot reach it.",
		cloud_credentials: "It takes the cloud credentials of a machine, not a sign-in.",
		on_machine: "It runs on the computer itself: there is no account to connect.",
		needs_address: "It asks for an address of yours, which cannot be connected yet.",
		other_program: "It reads the sign-in of another program on the computer.",
		runs_a_program: "It needs the provider's own program on the server.",
		environment: "It reads a variable of the computer where it works.",
	},
});

/** The longest name of an account the server takes. */
const LONGEST_NAME = 60;

/** What the person was doing when it failed, to say it beside it. */
type Problem = { where: "accounts" | "connect" | "teams"; why: Failure };

type Start = { way: string; replaces: string | null };

/** A sign-in that waits for one yes: `instead` is the one it takes the place of. */
type Before = { way: ModelWay; replaces: string | null; instead: string | undefined };

/** Models and accounts: what the person has connected, what they can connect, and their yes for a team. */
export function Models({
	spaces,
	agents,
	team,
	sought,
}: {
	spaces: readonly Space[];
	agents: readonly Agent[];
	team?: SpaceId | undefined;
	/** What was searched for: a fold that holds it is opened. */
	sought?: Thing | undefined;
}) {
	const say = useWords(all);
	const said = useWords(failures);
	const [providers, setProviders] = useState<ModelProvider[]>();
	const [accounts, setAccounts] = useState<ModelAccount[]>();
	// Nothing until they are read: a yes already given is never shown as a no.
	const [plans, setPlans] = useState<SpaceId[]>();
	const [failed, setFailed] = useState<Failure>();
	const reading = useWaiting(!accounts && !failed);
	const [problem, setProblem] = useState<Problem>();
	const [signIns, setSignIns] = useState<SigningIn[]>([]);
	const [started, setStarted] = useState<string>();
	/** Where the person asked for a sign-in that has not answered yet. */
	const [starting, setStarting] = useState<Problem["where"]>();
	const [chooser, setChooser] = useState<"all" | "key">();
	const [before, setBefore] = useState<Before>();
	/** The account in whose row another one of its provider was asked for. */
	const [from, setFrom] = useState<string>();
	const [risk, setRisk] = useState<Start & { warning: string }>();

	// What was asked before a later reading, or before a yes given here, no longer says how things are.
	const latest = useRef(0);
	const load = useCallback(() => {
		const asked = ++latest.current;
		// Each on its own: the list of providers needs the account service, and what is connected, removing it and
		// taking a yes back do not.
		Promise.allSettled([modelProviders(), modelAccounts(), teamPlans()]).then(([providers, accounts, plans]) => {
			if (asked !== latest.current) return;
			if (providers.status === "fulfilled") setProviders(providers.value);
			if (accounts.status === "fulfilled") setAccounts(accounts.value);
			if (plans.status === "fulfilled") setPlans(plans.value);
			const refused = [accounts, plans, providers].find((answer) => answer.status === "rejected");
			setFailed(refused && failureOf(refused.reason));
		});
	}, []);
	// Again on coming back to the window, and once there is a line: a sign-in goes on in the browser.
	useEffect(() => {
		const again = () => {
			load();
			resumeModelSignIns().catch(() => {});
		};
		again();
		addEventListener("focus", again);
		addEventListener("online", again);
		return () => {
			removeEventListener("focus", again);
			removeEventListener("online", again);
		};
	}, [load]);
	useEffect(() => watchModelSignIns(setSignIns, () => {}), []);
	// An account just connected is in the list.
	const connected = signIns.filter((s) => s.sign_in.status === "connected").length;
	useEffect(() => {
		if (connected) load();
	}, [connected, load]);

	const failing = (where: Problem["where"], cause: unknown) => {
		const why = failureOf(cause);
		setProblem({ where, why });
		announce(said[why]);
	};
	const start = async ({ way, replaces }: Start, acceptRisk = false) => {
		if (starting) return;
		const where = replaces || from ? "accounts" : "connect";
		setStarting(where);
		setProblem(undefined);
		try {
			const answer = await startModelSignIn(way, replaces, acceptRisk);
			setBefore(undefined);
			setRisk(undefined);
			if (answer.is === "risk") setRisk({ way, replaces, warning: answer.warning });
			else {
				setStarted(answer.id);
				setChooser(undefined);
				announce(say.started);
			}
		} catch (error) {
			setBefore(undefined);
			setRisk(undefined);
			failing(where, error);
		}
		setStarting(undefined);
	};
	/** Starts it at once, or says first what has to be switched on at the provider. */
	const choose = (way: ModelWay, replaces: string | null, instead?: string) => {
		if (way.setting) setBefore({ way, replaces, instead });
		else void start({ way: way.id, replaces });
	};
	const signAgain = (account: ModelAccount) => {
		const provider = providers?.find((p) => p.provider === account.provider);
		// An account of another kind signs in again as that kind.
		const way = provider?.others.find((w) => w.id === account.way && !w.off) ?? provider?.ways.find((w) => !w.off);
		if (way) choose(way, account.id);
		else void start({ way: account.way, replaces: account.id });
	};
	/**
	 * The account a sign-in takes the place of: the one signed in again, or, where the provider says nothing of whose an
	 * account is, the one already there from the same way.
	 */
	const replacedBy = ({ sign_in: signIn }: SigningIn) =>
		accounts?.find((a) =>
			signIn.replaces
				? a.id === signIn.replaces
				: a.provider === signIn.provider && a.way === signIn.way && a.connection === "sign_in" && !a.who,
		);
	/** What the person does in a sign-in under way. */
	const doing = ({ sign_in: signIn }: SigningIn) => {
		const provider = providers?.find((p) => p.provider === signIn.provider);
		return provider && [...provider.ways, ...provider.others].find((w) => w.id === signIn.way)?.way;
	};
	/** The other kinds of account of a provider that has several, without the one being tried. */
	const otherKinds = ({ sign_in: signIn }: SigningIn) => {
		const provider = providers?.find((p) => p.provider === signIn.provider);
		if (!provider?.others.length) return [];
		return [...provider.ways.slice(0, 1), ...provider.others].filter((w) => !w.off && w.id !== signIn.way);
	};
	/** The way after this one, for where this one cannot work. */
	const instead = ({ sign_in: signIn }: SigningIn) => {
		const ways = providers?.find((p) => p.provider === signIn.provider)?.ways.filter((w) => !w.off);
		const at = ways?.findIndex((w) => w.id === signIn.way) ?? -1;
		const next = at < 0 ? undefined : ways?.[at + 1];
		return next && (() => choose(next, signIn.replaces, signIn.id));
	};
	/** No to what has to be done first: the sign-in that could not work here goes too. */
	const refuse = () => {
		if (before?.instead) cancelModelSignIn(before.instead).catch((error) => failing("connect", error));
		setBefore(undefined);
	};
	const remove = async (account: ModelAccount) => {
		setProblem(undefined);
		try {
			await removeModelAccount(account.id);
			announce(say.removed);
			load();
		} catch (error) {
			failing("accounts", error);
		}
	};
	const rename = async (account: ModelAccount, label: string) => {
		setProblem(undefined);
		try {
			await nameModelAccount(account.id, label.trim() || null);
			announce(say.renamed);
			load();
		} catch (error) {
			failing("accounts", error);
		}
	};

	// Sent here for one team's yes: it is brought into view and takes the keyboard, once it is drawn.
	// Not while the skeleton still stands, which it does a moment after what it stands for has arrived.
	const drawn = !reading && !!accounts && !!plans;
	useEffect(() => {
		if (!drawn || !team) return;
		const asked = document.querySelector<HTMLInputElement>(`[data-team="${team}"] input`);
		asked?.scrollIntoView({ block: "center" });
		asked?.focus({ preventScroll: true });
	}, [drawn, team]);

	const teams = spaces.filter((space) => space.kind === "team");
	// What waits for the person first.
	const sorted = useMemo(
		() => [...(accounts ?? [])].sort((a, b) => Number(b.state === "expired") - Number(a.state === "expired")),
		[accounts],
	);
	/** The teams where an account of the person may serve. */
	const shared = teams.filter((team) => plans?.includes(team.id)).map((team) => team.name);
	const named = (id: string) => called(id, providers?.find((p) => p.provider === id)?.name ?? id);

	/** A sign-in under way, drawn where it is: in the row of the account it renews, or as a row of its own. */
	const signingIn = (signing: SigningIn, inside: boolean) => (
		<SignIn
			key={signing.sign_in.id}
			signing={signing}
			name={named(signing.sign_in.provider)}
			inside={inside}
			way={doing(signing)}
			previous={accounts?.find((a) => a.id === signing.sign_in.replaces)?.who ?? undefined}
			// With no list to hold it, there is nothing to wait for.
			listed={!accounts || !!failed || accounts.some((a) => a.id === signing.sign_in.account)}
			others={otherKinds(signing)}
			onOther={(way) => choose(way, signing.sign_in.replaces)}
			started={signing.sign_in.id === started}
			onInstead={instead(signing)}
			onRestart={(way, replaces) => void start({ way, replaces })}
		/>
	);
	/** What has to be said or answered before a sign-in of `replaces` starts, and what it failed at. */
	const asking = (place: string | null) => (
		<>
			{before && (before.replaces ?? from ?? null) === place && (
				<Inline label={say.beforeTitle} onLeave={refuse} className={look.ask ?? ""}>
					{before.instead && <p>{say.insteadCode}</p>}
					{before.way.setting && <SettingNote setting={before.way.setting} />}
					<div className={look.choice}>
						<Button kind="quiet" onClick={refuse}>
							{say.cancel}
						</Button>
						<Button
							kind="main"
							data-autofocus
							busy={!!starting}
							onClick={() => void start({ way: before.way.id, replaces: before.replaces })}
						>
							{say.go}
						</Button>
					</div>
				</Inline>
			)}
			{risk && (risk.replaces ?? from ?? null) === place && (
				<Inline label={say.riskTitle} onLeave={() => setRisk(undefined)} className={look.ask ?? ""}>
					<p className={look.name}>{say.riskTitle}</p>
					<p>
						{say.riskSays} <span lang="en">{risk.warning}</span>
					</p>
					<div className={look.choice}>
						<Button kind="quiet" data-autofocus onClick={() => setRisk(undefined)}>
							{say.cancel}
						</Button>
						<Button kind="main" busy={!!starting} onClick={() => void start(risk, true)}>
							{say.accept}
						</Button>
					</div>
				</Inline>
			)}
		</>
	);

	const fresh = signIns.filter((s) => !accounts?.some((a) => a.id === s.sign_in.replaces));
	const taken = new Set([...(accounts ?? []), ...fresh.map((s) => s.sign_in)].map((one) => one.provider));
	const empty = sorted.length === 0;
	const offered = FIRST.flatMap((first) => {
		const provider = providers?.find((p) => p.provider === first.provider);
		// With nothing connected each has its row, and the one under way takes its place.
		if (!provider || (!empty && taken.has(first.provider))) return [];
		return [{ ...first, plan: provider.plan, way: provider.ways.find((w) => !w.off) }];
	});
	const chooserOf = (which: "all" | "key") => () => {
		setFrom(undefined);
		setChooser(chooser === which ? undefined : which);
	};
	const inChooser = providers && chooser && (
		<Inline label={say.find} onLeave={() => setChooser(undefined)}>
			<Chooser key={chooser} providers={providers} keys={chooser === "key"} onPick={(way) => choose(way, null)} />
		</Inline>
	);
	const status = (
		<>
			{problem?.where === "connect" && <Notice tone="warning">{said[problem.why]}</Notice>}
			{starting === "connect" && <Waiting>{say.starting}</Waiting>}
			{asking(null)}
		</>
	);

	const teamsBlock =
		plans && teams.length > 0 ? (
			<section aria-labelledby="teams" data-setting="teams">
				<h3 id="teams">{say.teams}</h3>
				<p className={look.quiet}>{say.teamsHow}</p>
				{problem?.where === "teams" && <Notice tone="warning">{said[problem.why]}</Notice>}
				<div className={look.teams}>
					{teams.map(({ id, name }) => (
						<div key={id} data-team={id} data-asked={id === team ? "" : undefined}>
							<Switch
								label={`${say.use} ${name}`}
								detail={say.useDetail}
								checked={plans.includes(id)}
								onChange={(yes) => {
									setProblem(undefined);
									// Shown at once, and put back if the server says no.
									latest.current++;
									setPlans(yes ? [...plans, id] : plans.filter((one) => one !== id));
									setTeamPlan(id, yes).then(load, (error) => {
										failing("teams", error);
										load();
									});
								}}
							/>
						</div>
					))}
				</div>
			</section>
		) : undefined;

	return (
		<div className={look.models}>
			{failed && (
				<Notice tone="warning" action={{ label: say.retry, onAct: load }}>
					{said[failed]}
				</Notice>
			)}
			{reading && <Skeleton of="rows" label={say.loading} long={{ action: { label: say.retry, onAct: load } }} />}
			{/* Before the list is read, what is under way is still shown. */}
			{(reading || !accounts) && signIns.map((s) => signingIn(s, false))}
			{!reading && accounts && (
				<>
					{empty ? (
						<section aria-labelledby="accounts" data-setting="connect">
							<h3 id="accounts">{say.first}</h3>
							<p className={look.quiet}>{say.firstSays}</p>
							{problem?.where === "accounts" && <Notice tone="warning">{said[problem.why]}</Notice>}
							<div className={look.first}>
								{offered.map((first) => {
									const under = fresh.find((s) => s.sign_in.provider === first.provider);
									return under ? (
										signingIn(under, false)
									) : (
										<button
											key={first.provider}
											type="button"
											disabled={!first.way}
											onClick={() => first.way && choose(first.way, null)}
										>
											<Mark provider={first.provider} name={first.name} />
											<span>
												{first.name}
												{!first.way && <small> {say.offShort}</small>}
											</span>
										</button>
									);
								})}
								{fresh
									.filter((s) => !offered.some((first) => first.provider === s.sign_in.provider))
									.map((s) => signingIn(s, false))}
							</div>
							{status}
							{providers && (
								<div className={look.links}>
									<Button kind="quiet" aria-expanded={chooser === "key"} onClick={chooserOf("key")}>
										{say.haveKey}
									</Button>
									<Button kind="quiet" aria-expanded={chooser === "all"} onClick={chooserOf("all")}>
										{say.findOther}
									</Button>
								</div>
							)}
							{inChooser}
						</section>
					) : (
						<>
							<section aria-labelledby="accounts">
								<h3 id="accounts">{say.accounts}</h3>
								{problem?.where === "accounts" && <Notice tone="warning">{said[problem.why]}</Notice>}
								{starting === "accounts" && <Waiting>{say.starting}</Waiting>}
								{sorted.map((account, at) => {
									const way = providers?.find((p) => p.provider === account.provider)?.ways.find((w) => !w.off);
									const under = signIns.filter((s) => s.sign_in.replaces === account.id);
									return (
										<Account
											key={account.id}
											account={account}
											others={accounts.some(
												(a) => a.id !== account.id && a.provider === account.provider && a.state === "ok",
											)}
											shared={shared}
											onSignAgain={under.length ? undefined : () => signAgain(account)}
											onAnother={
												way &&
												(() => {
													setFrom(account.id);
													choose(way, null);
												})
											}
											// Searched for: the first row that offers it is open.
											sought={sought === "another" && at === 0}
											onName={(label) => void rename(account, label)}
											onRemove={() => void remove(account)}
											onEnded={load}
										>
											{under.map((s) => signingIn(s, true))}
											{asking(account.id)}
										</Account>
									);
								})}
								{fresh.map((s) => signingIn(s, false))}
							</section>
							{providers && (
								<section aria-labelledby="connect" data-setting="connect">
									<h3 id="connect">{say.connect}</h3>
									<div className={look.tiles}>
										{offered.map((first) => (
											<button
												key={first.provider}
												type="button"
												disabled={!first.way}
												onClick={() => {
													setFrom(undefined);
													if (first.way) choose(first.way, null);
												}}
											>
												<Mark provider={first.provider} name={first.name} />
												<span>
													{first.name}
													<small> {!first.way ? say.offShort : first.plan ? say.plan : say.byUse}</small>
												</span>
											</button>
										))}
										<button type="button" aria-expanded={chooser === "key"} onClick={chooserOf("key")}>
											<Icon name="key" />
											<span>
												{say.apiKey}
												<small> {say.byUse}</small>
											</span>
										</button>
										<button type="button" aria-expanded={chooser === "all"} onClick={chooserOf("all")}>
											<Icon name="search" />
											<span>
												{say.others(providers.filter((p) => !offered.some((o) => o.provider === p.provider)).length)}
												<small> {say.find}</small>
											</span>
										</button>
									</div>
									{status}
									{inChooser}
								</section>
							)}
						</>
					)}
					<Choices
						agents={agents}
						connected={accounts.length > 0}
						changed={accounts.map((a) => `${a.id} ${a.state}`).join()}
						sought={sought ?? (team ? "teams" : undefined)}
						teams={teamsBlock}
					/>
				</>
			)}
		</div>
	);
}

/** One account: what is left of its use where the provider says it, and under it what can be done with it. */
function Account({
	account,
	others,
	shared,
	onSignAgain,
	onAnother,
	sought,
	onName,
	onRemove,
	onEnded,
	children,
}: {
	account: ModelAccount;
	/** Another account of the same provider works. */
	others: boolean;
	/** The teams where an account of the person may serve. */
	shared: readonly string[];
	/** Nothing while it is being signed in again. */
	onSignAgain: (() => void) | undefined;
	/** Connects one more account of its provider. Nothing where that cannot be done. */
	onAnother: (() => void) | undefined;
	sought: boolean;
	onName(label: string): void;
	onRemove(): void;
	/** The server found that its sign-in has ended. */
	onEnded(): void;
	/** What is going on with it. */
	children: ReactNode;
}) {
	const say = useWords(all);
	const format = useFormats();
	const name = called(account.provider, account.name);
	const shown = account.label ?? name;
	const readable = account.state === "ok" || account.state === "limited";
	const [open, setOpen] = useState(sought);
	useEffect(() => {
		if (sought) setOpen(true);
	}, [sought]);
	const [doing, setDoing] = useState<"name" | "remove">();
	const [usage, setUsage] = useState<ModelUsage | "unread">();
	const read = useCallback(() => {
		setUsage(undefined);
		modelUsage(account.id).then(setUsage, (error) => {
			setUsage("unread");
			if (failureOf(error) === "expired") onEnded();
		});
	}, [account.id, onEnded]);
	useEffect(() => {
		if (readable) read();
	}, [readable, read]);
	const resetting = useResetting();
	const known = usage !== "unread" && usage?.plan;
	const plan = account.plan
		? [say.yourPlan, known].filter(Boolean).join(" ")
		: known || (account.connection === "key" ? say.key : say.byUse);
	const detail = [account.label ? name : undefined, plan, account.who].filter(Boolean).join(", ");
	// Switched off is said in a line of its own: it is too long to stand beside a name.
	const chip = { expired: say.expired, limited: say.limited, off: undefined, ok: undefined }[account.state];

	return (
		<article aria-label={shown} data-account={account.id} data-state={account.state}>
			<Fold
				lead={<Mark provider={account.provider} name={name} />}
				title={shown}
				detail={detail}
				end={
					chip ? (
						<span className={look.chip} data-state={account.state}>
							{chip}
						</span>
					) : (
						// Nothing to see where it works; said to who does not see.
						account.state === "ok" && <span className="unseen">{say.works}</span>
					)
				}
				open={open}
				onToggle={() => {
					setOpen(!open);
					setDoing(undefined);
				}}
				always={
					<>
						{account.state === "off" && <p className={look.quiet}>{say.off}</p>}
						{account.state === "limited" && account.limited_until !== null && (
							<p className={look.limited}>
								{" "}
								{resetting(account.limited_until).replace(/^./, (first) => first.toUpperCase())}
							</p>
						)}
						{readable &&
							(usage === undefined ? (
								<Waiting>{say.checking}</Waiting>
							) : usage === "unread" ? (
								<div className={look.unread}>
									<p className={look.quiet}>{say.unread}</p>
									<Button kind="quiet" onClick={read}>
										{say.retry}
									</Button>
								</div>
							) : (
								usage.limits.map((limit) => <Limit key={`${limit.label} ${limit.window}`} limit={limit} />)
							))}
						{account.state === "expired" && onSignAgain && (
							<Button kind="main" onClick={onSignAgain}>
								{say.signAgain}
							</Button>
						)}
						{children}
					</>
				}
			>
				<p className={look.quiet}>{say.since(format.date(account.connected_at))}</p>
				{doing === "name" && (
					<Name
						account={account}
						onSave={(label) => {
							setDoing(undefined);
							onName(label);
						}}
						onCancel={() => setDoing(undefined)}
					/>
				)}
				{doing === "remove" && (
					<Confirm
						question={say.removeTitle.replace("{name}", shown)}
						yes={say.remove}
						no={say.cancel}
						onYes={() => {
							setDoing(undefined);
							onRemove();
						}}
						onNo={() => setDoing(undefined)}
					>
						<p>{say.removeNow}</p>
						<p>{`${others ? say.removeOther : say.removeLast} ${name}.`}</p>
						{shared.length > 0 && <p>{`${say.removeTeams} ${shared.join(", ")}.`}</p>}
						<p className={look.quiet}>{say.removeProvider}</p>
					</Confirm>
				)}
				{/* Kept while one of them is going on, so that the focus has where to go back to. */}
				<div className={look.actions} hidden={!!doing}>
					{onAnother && (
						<Button data-setting="another" onClick={onAnother}>
							{say.another}
						</Button>
					)}
					<Button onClick={() => setDoing("name")}>{say.rename}</Button>
					<Button kind="quiet" onClick={() => setDoing("remove")}>
						{say.remove}
					</Button>
				</div>
			</Fold>
		</article>
	);
}

/** When something starts again: today the time says enough, later the day does. */
function useResetting() {
	const say = useWords(all);
	const format = useFormats();
	return (at: number) =>
		new Date(at).toDateString() === new Date().toDateString()
			? say.resetsAt(format.time(at))
			: say.resetsOn(format.weekday(at));
}

/** How long a window is, as omp names it: "5 Hour", "7 days". */
const WINDOW = /^(\d+)\s*(hour|day)s?$/i;

function Limit({ limit }: { limit: ModelLimit }) {
	const say = useWords(all);
	const format = useFormats();
	const window = limit.window?.match(WINDOW);
	// What is in brackets says which models the window counts.
	const models = limit.label.match(/\(([^)]+)\)$/)?.[1];
	const known = window
		? `${(window[2]?.toLowerCase() === "hour" ? say.hours : say.days)(Number(window[1]))}${models ? ` (${models})` : ""}`
		: say.named[limit.label];
	const name = known ?? limit.label;
	const used = limit.used === null ? undefined : Math.round(limit.used * 100);
	const resetting = useResetting();
	return (
		<div className={look.limit}>
			<div>
				<span>
					<span {...(known ? {} : { lang: "en" })}>{name}</span>
					{used !== undefined && `, ${format.number(used)}%`}
				</span>
				{limit.resets_at !== null && <span>{resetting(limit.resets_at)}</span>}
			</div>
			{used !== undefined && <Progress label={`${name}, ${used}% ${say.used}`} value={used} />}
		</div>
	);
}

/** Every provider omp has, by how it is paid, with why the ones that cannot be connected cannot. */
function Chooser({
	providers,
	keys,
	onPick,
}: {
	providers: readonly ModelProvider[];
	/** Only the ways with a key. */
	keys: boolean;
	onPick(way: ModelWay): void;
}) {
	const say = useWords(all);
	const kind = useWords(kinds);
	const reason = useWords(reasons);
	const [search, setSearch] = useState("");
	const field = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
	useEffect(() => field.current?.focus(), []);
	const asked = search.trim().toLocaleLowerCase();
	const found = providers
		.filter((p) => !keys || p.ways[0]?.way === "key")
		.filter((p) => `${p.name} ${p.provider}`.toLocaleLowerCase().includes(asked))
		.sort((a, b) => Number(!a.ways.length) - Number(!b.ways.length) || a.name.localeCompare(b.name));
	const row = (provider: ModelProvider) => {
		const way = provider.ways.find((w) => !w.off);
		const why = provider.unavailable;
		const detail = why
			? `${reason[why.code] ?? say.unavailable}${why.words ? ` ${why.words}` : ""}`
			: way
				? kind[way.way]
				: say.offShort;
		return (
			<Row
				key={provider.provider}
				title={provider.name}
				detail={detail}
				{...(way ? { onOpen: () => onPick(way) } : {})}
			/>
		);
	};
	const groups = keys
		? [{ title: say.keysOnly, of: found }]
		: [
				{ title: say.plans, of: found.filter((p) => p.plan) },
				{ title: say.keys, of: found.filter((p) => !p.plan) },
			];
	return (
		<div className={look.chooser}>
			<Field ref={field} type="search" label={say.search} value={search} onChange={setSearch} />
			{found.length === 0 && <p role="status">{say.noneFound}</p>}
			{groups.map(
				(group) =>
					group.of.length > 0 && (
						<section key={group.title} aria-label={group.title}>
							<h4>{group.title}</h4>
							<List label={group.title}>{group.of.map(row)}</List>
						</section>
					),
			)}
		</div>
	);
}

/** The account's name, written in its row. */
function Name({ account, onSave, onCancel }: { account: ModelAccount; onSave(label: string): void; onCancel(): void }) {
	const say = useWords(all);
	const [label, setLabel] = useState(account.label ?? "");
	const save = (event: FormEvent) => {
		event.preventDefault();
		onSave(label);
	};
	return (
		<Inline label={say.rename} onLeave={onCancel}>
			<form className={look.form} onSubmit={save}>
				<p className={look.quiet}>{say.nameHelp}</p>
				<Field label={say.nameLabel} value={label} onChange={setLabel} maxLength={LONGEST_NAME} data-autofocus />
				<div className={look.choice}>
					<Button kind="quiet" onClick={onCancel}>
						{say.cancel}
					</Button>
					<Button type="submit" kind="main">
						{say.save}
					</Button>
				</div>
			</form>
		</Inline>
	);
}
