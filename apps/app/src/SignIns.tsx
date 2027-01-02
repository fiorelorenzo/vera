import {
	cancelModelSignIn,
	forgetModelSignIn,
	type ModelWay,
	openLink,
	type SigningIn,
	tellModelSignIn,
} from "@vera/client";
import { announce, Button, Field, Icon, IconButton, Notice, useWaiting, useWords, Waiting, words } from "@vera/ui";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { failureOf, failures } from "./failures";
import look from "./Models.module.css";

const all = words({
	it: {
		again: "Nuovo accesso",
		offline: "Il server non risponde: riprovo appena torna.",
		contacting: "Contatto il fornitore",
		slow: "Ci sta mettendo più del solito.",
		checking: "Controllo",
		inBrowser: "Continua nel browser",
		openAgain: "Apri di nuovo il browser",
		stuck: "Non riesci?",
		where: "Dove hai l'account?",
		startUrl: "Indirizzo di accesso della tua azienda",
		awsRegion: "Regione AWS, per esempio eu-central-1",
		copyLink: "Copia l'indirizzo della pagina",
		code: "Scrivi questo codice nel browser:",
		copyCode: "Copia il codice",
		copied: "Copiato.",
		notCopied: "Non è stato possibile copiare.",
		notLoading: "Quando hai confermato, la pagina può non caricarsi: copia il suo indirizzo e incollalo qui.",
		pasteAddress: "Quando hai confermato, copia l'indirizzo dalla barra del browser, o il codice che vedi.",
		pasted: "Indirizzo o codice",
		rejected: "Quello che hai incollato non è di questo collegamento. Copialo di nuovo.",
		confirm: "Conferma",
		key: "Incolla la chiave",
		email: "Indirizzo email",
		emailCode: "Codice ricevuto per email",
		authenticator: "Codice dell'app di autenticazione",
		answer: "La tua risposta",
		maybeEmpty: "Se non ti serve, lascialo vuoto.",
		keyHere: "Incolla qui la chiave.",
		copyKey: "Copia la chiave dalla pagina nel browser e incollala qui.",
		asks: "Il fornitore chiede:",
		says: "Il fornitore dice:",
		cancel: "Annulla il collegamento",
		stop: "Annulla",
		connected: "Collegato.",
		cancelled: "Collegamento annullato.",
		expired: "Il tempo è scaduto: un collegamento dura 10 minuti.",
		interrupted: "Il collegamento si è interrotto sul server.",
		switchedOff: "L'amministratore del server ha spento questo fornitore.",
		noKey: "Non è stata data nessuna chiave.",
		ownAddress: "Un indirizzo personale o aziendale non si può ancora collegare.",
		refused: "Il fornitore ha rifiutato il collegamento.",
		otherAccount: "Hai usato un altro account. Riprova con quello di prima.",
		retry: "Riprova",
		close: "Chiudi",
		codeSetting:
			"Il codice funziona solo se è attivato nel tuo account ChatGPT: Impostazioni, Sicurezza e accesso, accesso con codice per Codex. Negli account aziendali lo attiva l'amministratore.",
		otherSetting: "Prima va attivato nelle impostazioni del fornitore.",
		openSettings: "Apri le impostazioni di ChatGPT",
		settings: "Impostazioni",
	},
	en: {
		again: "Signing in again",
		offline: "The server does not answer: trying again as soon as it does.",
		contacting: "Contacting the provider",
		slow: "This is taking longer than usual.",
		checking: "Checking",
		inBrowser: "Go on in your browser",
		openAgain: "Open the browser again",
		stuck: "Can't get in?",
		where: "Where is your account?",
		startUrl: "Your company's sign-in address",
		awsRegion: "AWS region, for example eu-central-1",
		copyLink: "Copy the page's address",
		code: "Type this code in your browser:",
		copyCode: "Copy the code",
		copied: "Copied.",
		notCopied: "It could not be copied.",
		notLoading: "Once you have confirmed, the page may not load: copy its address and paste it here.",
		pasteAddress: "Once you have confirmed, copy the address from the browser's bar, or the code you see.",
		pasted: "Address or code",
		rejected: "What you pasted does not belong to this connection. Copy it again.",
		confirm: "Confirm",
		key: "Paste the key",
		email: "Email address",
		emailCode: "Code sent to your email",
		authenticator: "Code from your authenticator app",
		answer: "Your answer",
		maybeEmpty: "Leave it empty if you do not need it.",
		keyHere: "Paste the key here.",
		copyKey: "Copy the key from the page in your browser and paste it here.",
		asks: "The provider asks:",
		says: "The provider says:",
		cancel: "Cancel the connection",
		stop: "Cancel",
		connected: "Connected.",
		cancelled: "Connection cancelled.",
		expired: "Time ran out: a connection lasts 10 minutes.",
		interrupted: "The connection stopped on the server.",
		switchedOff: "The server's administrator has switched this provider off.",
		noKey: "No key was given.",
		ownAddress: "A custom or company address cannot be connected yet.",
		refused: "The provider refused the connection.",
		otherAccount: "You used a different account. Try again with the one from before.",
		retry: "Retry",
		close: "Close",
		codeSetting:
			"The code works only if it is switched on in your ChatGPT account: Settings, Security and login, device code sign-in for Codex. In a company account the administrator switches it on.",
		otherSetting: "It has to be switched on in the provider's settings first.",
		openSettings: "Open ChatGPT settings",
		settings: "Settings",
	},
});

/** What the person says of their account, where a provider has accounts of several kinds: by the way that takes it. */
const kinds = words<Record<string, string>>({
	it: {
		devin: "Uso un account Devin",
		"devin-windsurf": "Uso Windsurf Enterprise",
		kiro: "Entro con Google",
		"kiro-github": "Entro con GitHub",
		"kiro-builder": "Ho un AWS Builder ID",
		"kiro-company": "Uso l'account della mia azienda",
		"kiro-key": "Ho una chiave API",
	},
	en: {
		devin: "I use a Devin account",
		"devin-windsurf": "I use Windsurf Enterprise",
		kiro: "I sign in with Google",
		"kiro-github": "I sign in with GitHub",
		"kiro-builder": "I have an AWS Builder ID",
		"kiro-company": "I use my company's account",
		"kiro-key": "I have an API key",
	},
});

/** The regions omp offers by number, by its name of each. A custom address is not offered: the service refuses it. */
const REGION = /(\d)=(International|China|US|EU)\b/g;
const regions = words<Record<string, string>>({
	it: { International: "Internazionale", China: "Cina", US: "Stati Uniti", EU: "Europa" },
	en: { International: "International", China: "China", US: "United States", EU: "Europe" },
});

/** The region of the place this device's clock is set to, as omp names them. */
function here(): string {
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	if (/^Asia\/(Shanghai|Chongqing|Harbin|Urumqi)$/.test(zone)) return "China";
	if (zone.startsWith("Europe/")) return "EU";
	return zone.startsWith("America/") ? "US" : "International";
}

/** How long the provider may take before it is said to be slow. */
const SLOW_MS = 6000;

/** Where ChatGPT keeps the switch for signing in with a code. */
const CHATGPT_SECURITY = "https://chatgpt.com/settings/security";

/** What has to be switched on at the provider before a sign-in, and where. */
export function SettingNote({ setting }: { setting: string }) {
	const say = useWords(all);
	const chatgpt = setting === "chatgpt_device_code";
	return (
		<div className={look.setting}>
			<p>{chatgpt ? say.codeSetting : say.otherSetting}</p>
			{chatgpt && (
				<Button aria-label={say.openSettings} onClick={() => void openLink(CHATGPT_SECURITY)}>
					<Icon name="external" />
					{say.settings}
				</Button>
			)}
		</div>
	);
}

/** Why a sign-in failed, in our words where the server or the account service say it by a code. */
function why(error: string, say: (typeof all)["it"]) {
	const known: Record<string, string> = {
		interrupted: say.interrupted,
		"The sign-in stopped": say.interrupted,
		switched_off: say.switchedOff,
		"No key was given": say.noKey,
		"A custom or Enterprise address is not supported yet.": say.ownAddress,
		other_account: say.otherAccount,
	};
	return known[error];
}

/** One sign-in under way, from what the server shows to its end. */
export function SignIn({
	signing,
	name,
	inside,
	others,
	started,
	onInstead,
	onOther,
	onRestart,
}: {
	signing: SigningIn;
	/** What the provider is called on the page. */
	name: string;
	/** It is drawn in the row of the account it renews, which already says the name. */
	inside?: boolean | undefined;
	/** The sign-ins for an account of another kind, for who cannot get in with this one. */
	others: readonly ModelWay[];
	/** The person just started it: it takes the focus, and its page opens in the browser by itself. */
	started: boolean;
	/** Takes the way that stands in for this one, where this one cannot work here. */
	onInstead?: (() => void) | undefined;
	/** Starts the sign-in of another kind of account in this one's place. */
	onOther(way: ModelWay): void;
	/** Starts the same sign-in again. */
	onRestart(way: string, replaces: string | null): void;
}) {
	const say = useWords(all);
	const said = useWords(failures);
	const kind = useWords(kinds);
	const { sign_in: signIn, offline, listening } = signing;
	const { id, status, show, ask, paste, rejected, error } = signIn;
	const url = show?.url;
	const code = show?.code;
	/** The page sends the browser back here, and this device hears it: nothing is left to paste. */
	const heard = !!show?.returns_to && listening;
	const title = `sign-in-${id}`;
	const heading = useRef<HTMLHeadingElement>(null);
	/** What could not be done about it. */
	const [failed, setFailed] = useState<string>();
	const [copied, setCopied] = useState<string>();
	/** The system did not open the browser: the address is there to copy. */
	const [unopened, setUnopened] = useState(false);
	/** The page that was there when the person answered a question: with no new one, the browser has no part left. */
	const [answered, setAnswered] = useState<string>();
	/** The person could not get in: the other kinds of account are shown. */
	const [stuck, setStuck] = useState(false);

	useEffect(() => {
		if (started) heading.current?.focus();
	}, [started]);
	const contacting = status === "working" && !show && !ask;
	const reaching = useWaiting(contacting);

	const ended =
		status === "connected"
			? say.connected
			: status === "cancelled"
				? say.cancelled
				: status === "expired"
					? say.expired
					: status === "failed"
						? (why(error ?? "", say) ?? say.refused)
						: undefined;
	useEffect(() => {
		if (ended) announce(`${name}: ${ended}`);
	}, [ended, name]);
	const question = ask?.message;
	useEffect(() => {
		if (question) announce(`${name}: ${question}`);
	}, [question, name]);
	const mistaken = rejected && !heard;
	useEffect(() => {
		if (mistaken) announce(say.rejected);
	}, [mistaken, say]);

	const attempt = (done: Promise<unknown>) => {
		setFailed(undefined);
		return done.catch((cause) => setFailed(said[failureOf(cause)]));
	};
	const open = useCallback(
		(address: string) => {
			setFailed(undefined);
			setUnopened(false);
			openLink(address).catch((cause) => {
				setFailed(said[failureOf(cause)]);
				setUnopened(true);
			});
		},
		[said],
	);
	// No press that the app can make by itself: each page of a sign-in the person started opens once.
	const opened = useRef<string>(undefined);
	const unheard = !!show?.returns_to && !listening;
	/** Another way takes its place, and nothing of this one is shown meanwhile. */
	const leaving = started && unheard && !!onInstead;
	useEffect(() => {
		if (!started || status !== "working" || !url || opened.current === url) return;
		opened.current = url;
		if (unheard && onInstead) onInstead();
		else open(url);
	}, [started, status, url, unheard, onInstead, open]);
	const copy = (text: string) =>
		navigator.clipboard.writeText(text).then(
			() => {
				setCopied(text);
				announce(say.copied);
			},
			() => setFailed(say.notCopied),
		);

	return (
		<section className={look.signIn} aria-labelledby={title} data-status={status} data-inside={inside ? "" : undefined}>
			<header className={inside ? "unseen" : ""}>
				<h4 id={title} ref={heading} tabIndex={-1}>
					{name}
				</h4>
			</header>
			{signIn.replaces && <p className={look.quiet}>{say.again}</p>}
			{offline && status === "working" && <Notice tone="warning">{say.offline}</Notice>}
			{status === "working" && reaching && (
				<Waiting long={{ after: SLOW_MS, words: say.slow }}>{say.contacting}</Waiting>
			)}
			{status === "working" && !reaching && !contacting && !leaving && (
				<>
					{code && (
						<>
							<p>{say.code}</p>
							<div className={look.code}>
								<output>{code}</output>
								<IconButton
									icon={copied === code ? "check" : "copy"}
									label={say.copyCode}
									onClick={() => void copy(code)}
								/>
							</div>
						</>
					)}
					{mistaken && (
						<Notice tone="warning" icon="warning">
							{say.rejected}
						</Notice>
					)}
					{ask ? (
						<Question
							key={ask.message}
							id={id}
							ask={ask}
							inBrowser={!!show}
							attempt={attempt}
							onAnswered={() => setAnswered(url ?? "")}
						/>
					) : url && answered !== url ? (
						// The provider's page is the person's to finish: nothing says it is taking long.
						<Waiting long={false}>{say.inBrowser}</Waiting>
					) : (
						<Waiting>{say.checking}</Waiting>
					)}
					{show && paste && !ask && !heard && (
						<Paste id={id} hint={show.returns_to ? say.notLoading : say.pasteAddress} attempt={attempt} />
					)}
					{url && (
						<div className={look.actions}>
							<Button kind="quiet" className={look.reopen ?? ""} onClick={() => open(url)}>
								{say.openAgain}
							</Button>
							{unopened && (
								<IconButton
									icon={copied === url ? "check" : "copy"}
									label={say.copyLink}
									onClick={() => void copy(url)}
								/>
							)}
						</div>
					)}
				</>
			)}
			{ended && (
				<>
					<p className={status === "failed" ? look.expired : status === "connected" ? look.works : look.limited}>
						{ended}
					</p>
					{status === "failed" && error && !why(error, say) && (
						<p className={look.quiet}>
							{say.says} <span lang="en">{error}</span>
						</p>
					)}
				</>
			)}
			{others.length > 0 && status !== "connected" && (
				<>
					<div className={look.actions}>
						<Button kind="quiet" className={look.reopen ?? ""} aria-expanded={stuck} onClick={() => setStuck(!stuck)}>
							{say.stuck}
						</Button>
					</div>
					{stuck && (
						<div className={look.actions}>
							{others.map((way) => (
								<Button key={way.id} onClick={() => onOther(way)}>
									{kind[way.id] ?? way.name}
								</Button>
							))}
						</div>
					)}
				</>
			)}
			{failed && <Notice tone="warning">{failed}</Notice>}
			{/* The way out of it, in words, at its foot. */}
			<div className={look.actions}>
				{(status === "failed" || status === "expired") && (
					<Button
						aria-describedby={title}
						onClick={() => {
							void forgetModelSignIn(id);
							onRestart(signIn.way, signIn.replaces);
						}}
					>
						{say.retry}
					</Button>
				)}
				<Button
					kind="quiet"
					aria-label={ended ? undefined : say.cancel}
					aria-describedby={title}
					onClick={() => void attempt(ended ? forgetModelSignIn(id) : cancelModelSignIn(id))}
				>
					{ended ? say.close : say.stop}
				</Button>
			</div>
		</section>
	);
}

type Attempt = (done: Promise<unknown>) => Promise<unknown>;

/** What omp asks: a key, an address, a code, or something it says in its own words. */
function Question({
	id,
	ask,
	inBrowser,
	attempt,
	onAnswered,
}: {
	id: string;
	ask: NonNullable<SigningIn["sign_in"]["ask"]>;
	/** A page of the provider was opened for it. */
	inBrowser: boolean;
	attempt: Attempt;
	onAnswered(): void;
}) {
	const say = useWords(all);
	const region = useWords(regions);
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const words = ask.message.toLowerCase();
	const known = words.includes("email address")
		? say.email
		: words.includes("sent to your email")
			? say.emailCode
			: words.includes("authenticator")
				? say.authenticator
				: words === "enter start url"
					? say.startUrl
					: words === "enter region"
						? say.awsRegion
						: undefined;
	const label = ask.secret ? say.key : (known ?? say.answer);
	const empty = !typed.trim() && !ask.allowEmpty;
	const give = async (given: string) => {
		setBusy(true);
		onAnswered();
		await attempt(tellModelSignIn(id, { answer: given }));
		setBusy(false);
	};
	const answer = (event: FormEvent) => {
		event.preventDefault();
		if (empty || busy) return;
		// Not kept once given: it can be a key.
		setTyped("");
		void give(typed);
	};
	const places = [...ask.message.matchAll(REGION)];
	if (places.length) {
		const home = here();
		// The one of where the person is comes first.
		places.sort((a, b) => Number(b[2] === home) - Number(a[2] === home));
		return (
			<div className={look.form}>
				<p>{say.where}</p>
				<div className={look.actions}>
					{places.map(([, number = "", name = ""]) => (
						<Button key={number} busy={busy} onClick={() => void give(number)}>
							{region[name]}
						</Button>
					))}
				</div>
			</div>
		);
	}
	return (
		<form className={look.form} onSubmit={answer}>
			{(known || ask.secret) && <p>{known ?? (inBrowser ? say.copyKey : say.keyHere)}</p>}
			{!known && (
				<p className={ask.secret ? look.quiet : undefined}>
					{say.asks} <span lang="en">{ask.message}</span>
				</p>
			)}
			{ask.allowEmpty && <p className={look.quiet}>{say.maybeEmpty}</p>}
			<Field
				label={label}
				value={typed}
				onChange={setTyped}
				type={ask.secret ? "password" : "text"}
				spellCheck={false}
				autoCapitalize="off"
				{...(ask.placeholder ? { placeholder: ask.placeholder } : {})}
			/>
			<Button type="submit" kind="main" busy={busy} disabled={empty}>
				{say.confirm}
			</Button>
		</form>
	);
}

/** The address the provider sent the browser to, or the code on its page. */
function Paste({ id, hint, attempt }: { id: string; hint: string | undefined; attempt: Attempt }) {
	const say = useWords(all);
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const send = async (event: FormEvent) => {
		event.preventDefault();
		const given = typed.trim();
		if (!given || busy) return;
		setBusy(true);
		setTyped("");
		await attempt(tellModelSignIn(id, { paste: given }));
		setBusy(false);
	};
	return (
		<form className={look.form} onSubmit={send}>
			{hint && <p>{hint}</p>}
			<Field label={say.pasted} value={typed} onChange={setTyped} spellCheck={false} autoCapitalize="off" />
			<Button type="submit" busy={busy} disabled={!busy && !typed.trim()}>
				{say.confirm}
			</Button>
		</form>
	);
}
