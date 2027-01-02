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
	Dialog,
	Field,
	Icon,
	IconButton,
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
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Choices } from "./Choices";
import { failureOf, failures } from "./failures";
import { Mark } from "./Mark";
import look from "./Models.module.css";
import { SettingNote, SignIn } from "./SignIns";

const all = words({
	it: {
		connecting: "Collegamenti in corso",
		accounts: "I tuoi account",
		loading: "Carico i tuoi account…",
		retry: "Riprova",
		none: "Nessun account collegato. Prima collegane uno qui sotto: poi scegli i modelli di ogni lavoro.",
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
		renameTitle: "Dai un nome all'account",
		nameLabel: "Nome dell'account",
		nameHelp: "Serve a distinguere due account dello stesso fornitore. Lascialo vuoto per toglierlo.",
		save: "Salva",
		cancel: "Annulla",
		removeTitle: "Scollegare l'account?",
		removeNow: "Vera cancella l'accesso, e le risposte in corso che lo usano si fermano subito.",
		removeOther: "Poi i tuoi agenti usano il tuo altro account di",
		removeLast: "I lavori che lo usano si fermano finché non colleghi di nuovo",
		removeTeams: "Vale anche nei team dove hai dato il consenso:",
		removeProvider: "L'abbonamento o la chiave restano dal fornitore: se non ti servono, chiudili lì.",
		removed: "Account scollegato.",
		renamed: "Nome salvato.",
		connect: "Collega un account",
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
		teams: "Il tuo piano nei team",
		teamsHow:
			"Nelle conversazioni di un team, il tuo agente può usare i tuoi account solo se dici di sì. Rispondono così solo le tue parole, con il tuo abbonamento o la tua chiave.",
		use: "Usa i miei account in",
		useDetail: "Puoi toglierlo quando vuoi: le risposte in corso si fermano.",
		unavailable: "Non si può collegare.",
	},
	en: {
		connecting: "Connections in progress",
		accounts: "Your accounts",
		loading: "Loading your accounts…",
		retry: "Retry",
		none: "No account connected. First connect one below: then you choose the models for each kind of work.",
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
		renameTitle: "Name this account",
		nameLabel: "Account name",
		nameHelp: "It tells two accounts of one provider apart. Leave it empty to take the name away.",
		save: "Save",
		cancel: "Cancel",
		removeTitle: "Disconnect the account?",
		removeNow: "Vera deletes the sign-in, and the answers under way that use it stop at once.",
		removeOther: "Your agents then use your other account of",
		removeLast: "Work that uses it stops until you connect again",
		removeTeams: "This holds in the teams where you said yes too:",
		removeProvider: "The subscription or key stays with the provider: if you do not need it, end it there.",
		removed: "Account disconnected.",
		renamed: "Name saved.",
		connect: "Connect an account",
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
		teams: "Your plan in teams",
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
}: {
	spaces: readonly Space[];
	agents: readonly Agent[];
	team?: SpaceId | undefined;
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
	const [risk, setRisk] = useState<Start & { warning: string }>();
	const [removing, setRemoving] = useState<ModelAccount>();
	const [naming, setNaming] = useState<ModelAccount>();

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
		setStarting(replaces ? "accounts" : "connect");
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
			failing(replaces ? "accounts" : "connect", error);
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
		setRemoving(undefined);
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
		setNaming(undefined);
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
	const others =
		removing && accounts?.some((a) => a.id !== removing.id && a.provider === removing.provider && a.state === "ok");
	/** The teams where an account of the person may serve. */
	const shared = teams.filter((team) => plans?.includes(team.id)).map((team) => team.name);

	return (
		<div className={look.models}>
			{signIns.length > 0 && (
				<section aria-labelledby="connecting">
					<h3 id="connecting">{say.connecting}</h3>
					{signIns.map((signing) => (
						<SignIn
							key={signing.sign_in.id}
							signing={signing}
							name={called(
								signing.sign_in.provider,
								providers?.find((p) => p.provider === signing.sign_in.provider)?.name ?? signing.sign_in.provider,
							)}
							way={doing(signing)}
							old={replacedBy(signing)}
							// With no list to hold it, there is nothing to wait for.
							listed={!accounts || !!failed || accounts.some((a) => a.id === signing.sign_in.account)}
							others={otherKinds(signing)}
							started={signing.sign_in.id === started}
							onInstead={instead(signing)}
							onOther={(way) => choose(way, signing.sign_in.replaces)}
							onRestart={(way, replaces) => void start({ way, replaces })}
						/>
					))}
				</section>
			)}
			{failed && (
				<Notice tone="warning" action={{ label: say.retry, onAct: load }}>
					{said[failed]}
				</Notice>
			)}
			{reading && <Skeleton of="rows" label={say.loading} long={{ action: { label: say.retry, onAct: load } }} />}
			{!reading && accounts && (
				<>
					<Choices
						agents={agents}
						connected={accounts.length > 0}
						changed={accounts.map((a) => `${a.id} ${a.state}`).join()}
					/>
					<section aria-labelledby="accounts">
						<h3 id="accounts">{say.accounts}</h3>
						{problem?.where === "accounts" && <Notice tone="warning">{said[problem.why]}</Notice>}
						{starting === "accounts" && <Waiting>{say.starting}</Waiting>}
						{sorted.length === 0 ? (
							<p className={look.quiet}>{say.none}</p>
						) : (
							<div className={look.accounts}>
								{sorted.map((account) => (
									<Account
										key={account.id}
										account={account}
										onSignAgain={() => signAgain(account)}
										onName={() => setNaming(account)}
										onRemove={() => setRemoving(account)}
										onEnded={load}
									/>
								))}
							</div>
						)}
					</section>
					{providers && (
						<section aria-labelledby="connect">
							<h3 id="connect">{say.connect}</h3>
							{problem?.where === "connect" && <Notice tone="warning">{said[problem.why]}</Notice>}
							{starting === "connect" && <Waiting>{say.starting}</Waiting>}
							<div className={look.tiles}>
								{FIRST.map((first) => {
									const provider = providers.find((p) => p.provider === first.provider);
									const way = provider?.ways.find((w) => !w.off);
									return (
										provider && (
											<button
												key={first.provider}
												type="button"
												disabled={!way}
												onClick={() => way && choose(way, null)}
											>
												<Mark provider={first.provider} name={first.name} />
												{first.name}
												{!way && <small>{say.offShort}</small>}
											</button>
										)
									);
								})}
								<button
									type="button"
									aria-expanded={chooser === "all"}
									onClick={() => setChooser(chooser === "all" ? undefined : "all")}
								>
									<Icon name="plus" />
									{say.other}
								</button>
								<button
									type="button"
									aria-expanded={chooser === "key"}
									onClick={() => setChooser(chooser === "key" ? undefined : "key")}
								>
									<Icon name="key" />
									{say.apiKey}
								</button>
							</div>
							{chooser && (
								<Chooser
									key={chooser}
									providers={providers}
									keys={chooser === "key"}
									onPick={(way) => choose(way, null)}
								/>
							)}
						</section>
					)}
					{plans && teams.length > 0 && (
						<section aria-labelledby="teams">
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
					)}
				</>
			)}

			<Dialog open={!!before} onClose={refuse} title={say.beforeTitle}>
				{before?.way.setting && (
					<>
						{before.instead && <p>{say.insteadCode}</p>}
						<SettingNote setting={before.way.setting} />
					</>
				)}
				<div className={look.choice}>
					<Button kind="quiet" onClick={refuse}>
						{say.cancel}
					</Button>
					<Button
						kind="main"
						data-autofocus
						busy={!!starting}
						onClick={() => before && void start({ way: before.way.id, replaces: before.replaces })}
					>
						{say.go}
					</Button>
				</div>
			</Dialog>
			<Dialog open={!!risk} onClose={() => setRisk(undefined)} title={say.riskTitle}>
				<p>
					{say.riskSays} <span lang="en">{risk?.warning}</span>
				</p>
				<div className={look.choice}>
					<Button kind="quiet" data-autofocus onClick={() => setRisk(undefined)}>
						{say.cancel}
					</Button>
					<Button kind="main" busy={!!starting} onClick={() => risk && void start(risk, true)}>
						{say.accept}
					</Button>
				</div>
			</Dialog>
			<Dialog open={!!removing} onClose={() => setRemoving(undefined)} title={say.removeTitle}>
				{removing && (
					<>
						<p className={look.name}>{removing.label ?? called(removing.provider, removing.name)}</p>
						<p>{say.removeNow}</p>
						<p>{`${others ? say.removeOther : say.removeLast} ${called(removing.provider, removing.name)}.`}</p>
						{shared.length > 0 && <p>{`${say.removeTeams} ${shared.join(", ")}.`}</p>}
						<p className={look.quiet}>{say.removeProvider}</p>
					</>
				)}
				<div className={look.choice}>
					<Button kind="quiet" data-autofocus onClick={() => setRemoving(undefined)}>
						{say.cancel}
					</Button>
					<Button kind="main" onClick={() => removing && void remove(removing)}>
						{say.remove}
					</Button>
				</div>
			</Dialog>
			<Dialog open={!!naming} onClose={() => setNaming(undefined)} title={say.renameTitle}>
				{naming && <Name key={naming.id} account={naming} onSave={rename} onCancel={() => setNaming(undefined)} />}
			</Dialog>
		</div>
	);
}

/** One account, with what is left of its use where the provider says it. */
function Account({
	account,
	onSignAgain,
	onName,
	onRemove,
	onEnded,
}: {
	account: ModelAccount;
	onSignAgain(): void;
	onName(): void;
	onRemove(): void;
	/** The server found that its sign-in has ended. */
	onEnded(): void;
}) {
	const say = useWords(all);
	const format = useFormats();
	const name = called(account.provider, account.name);
	const heading = `account-${account.id}`;
	const readable = account.state === "ok" || account.state === "limited";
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
	const plan =
		(usage !== "unread" && usage?.plan) ||
		(account.plan ? say.plan : account.connection === "key" ? say.key : say.byUse);
	const detail = [account.label ? name : undefined, plan, account.who, say.since(format.date(account.connected_at))]
		.filter(Boolean)
		.join(", ");

	return (
		<article className={look.account} aria-labelledby={heading} data-state={account.state}>
			<header>
				<Mark provider={account.provider} name={name} />
				<span>
					<h4 id={heading}>{account.label ?? name}</h4>
					<small>{detail}</small>
				</span>
				<div>
					{account.state === "expired" && (
						<IconButton icon="renew" label={say.signAgain} aria-describedby={heading} onClick={onSignAgain} />
					)}
					<IconButton icon="edit" label={say.rename} aria-describedby={heading} onClick={onName} />
					<IconButton icon="unlink" label={say.remove} aria-describedby={heading} onClick={onRemove} />
				</div>
			</header>
			{account.state === "expired" ? (
				<p className={look.expired}>{say.expired}</p>
			) : account.state === "off" ? (
				<p className={look.quiet}>{say.off}</p>
			) : account.state === "limited" ? (
				<p className={look.limited}>
					{say.limited}
					{account.limited_until !== null && `, ${resetting(account.limited_until)}`}
				</p>
			) : (
				// Nothing to see where it works, as in the prototype; said to who does not see.
				<p className="unseen">{say.works}</p>
			)}
			{readable &&
				(usage === undefined ? (
					<Waiting>{say.checking}</Waiting>
				) : usage === "unread" ? (
					<div className={look.unread}>
						<p className={look.quiet}>{say.unread}</p>
						<IconButton icon="renew" label={say.retry} aria-describedby={heading} onClick={read} />
					</div>
				) : (
					usage.limits.map((limit) => <Limit key={`${limit.label} ${limit.window}`} limit={limit} />)
				))}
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

function Name({
	account,
	onSave,
	onCancel,
}: {
	account: ModelAccount;
	onSave(account: ModelAccount, label: string): void;
	onCancel(): void;
}) {
	const say = useWords(all);
	const [label, setLabel] = useState(account.label ?? "");
	const save = (event: FormEvent) => {
		event.preventDefault();
		onSave(account, label);
	};
	return (
		<form className={look.form} onSubmit={save}>
			<p>{say.nameHelp}</p>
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
	);
}
