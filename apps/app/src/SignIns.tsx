import {
	cancelModelSignIn,
	forgetModelSignIn,
	type ModelProvider,
	openLink,
	type SigningIn,
	tellModelSignIn,
} from "@vera/client";
import { announce, Button, Field, Icon, IconButton, Notice, useWaiting, useWords, Waiting, words } from "@vera/ui";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { failureOf, failures } from "./failures";
import look from "./Models.module.css";

const all = words({
	it: {
		again: "Nuovo accesso",
		offline: "Il server non risponde: riprovo appena torna.",
		contacting: "Contatto il fornitore…",
		slow: "Ci sta mettendo più del solito.",
		checking: "Controllo…",
		open: "Apri la pagina di accesso",
		openShort: "Apri",
		copyLink: "Copia l'indirizzo della pagina",
		code: "Scrivi questo codice sulla pagina di accesso:",
		copyCode: "Copia il codice",
		copied: "Copiato.",
		notCopied: "Non è stato possibile copiare.",
		waiting: "Aspetto la tua conferma sulla pagina…",
		comeBack: "Quando hai confermato, torna qui: il collegamento si completa da solo.",
		notLoading: "Quando hai confermato, la pagina può non caricarsi: copia il suo indirizzo e incollalo qui.",
		pasteFallback: "Se non si completa da solo, copia l'indirizzo della pagina dove il browser si è fermato.",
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
		asks: "Il fornitore chiede:",
		says: "Il fornitore dice:",
		cancel: "Annulla il collegamento",
		connected: "Collegato.",
		cancelled: "Collegamento annullato.",
		expired: "Il tempo è scaduto: un collegamento dura 10 minuti.",
		interrupted: "Il collegamento si è interrotto sul server.",
		switchedOff: "L'amministratore del server ha spento questo fornitore.",
		noKey: "Non è stata data nessuna chiave.",
		ownAddress: "Un indirizzo personale o aziendale non si può ancora collegare.",
		refused: "Il fornitore ha rifiutato il collegamento.",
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
		contacting: "Contacting the provider…",
		slow: "This is taking longer than usual.",
		checking: "Checking…",
		open: "Open the sign-in page",
		openShort: "Open",
		copyLink: "Copy the page's address",
		code: "Type this code on the sign-in page:",
		copyCode: "Copy the code",
		copied: "Copied.",
		notCopied: "It could not be copied.",
		waiting: "Waiting for you to confirm on the page…",
		comeBack: "Once you have confirmed, come back here: the connection completes by itself.",
		notLoading: "Once you have confirmed, the page may not load: copy its address and paste it here.",
		pasteFallback: "If it does not complete by itself, copy the address of the page where the browser stopped.",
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
		asks: "The provider asks:",
		says: "The provider says:",
		cancel: "Cancel the connection",
		connected: "Connected.",
		cancelled: "Connection cancelled.",
		expired: "Time ran out: a connection lasts 10 minutes.",
		interrupted: "The connection stopped on the server.",
		switchedOff: "The server's administrator has switched this provider off.",
		noKey: "No key was given.",
		ownAddress: "A custom or company address cannot be connected yet.",
		refused: "The provider refused the connection.",
		retry: "Retry",
		close: "Close",
		codeSetting:
			"The code works only if it is switched on in your ChatGPT account: Settings, Security and login, device code sign-in for Codex. In a company account the administrator switches it on.",
		otherSetting: "It has to be switched on in the provider's settings first.",
		openSettings: "Open ChatGPT settings",
		settings: "Settings",
	},
});

/** How long the provider may take before it is said to be slow. */
const SLOW_MS = 6000;

/** Where ChatGPT keeps the switch for signing in with a code. */
const CHATGPT_SECURITY = "https://chatgpt.com/settings/security";

/** What has to be switched on at the provider before a way of signing in, and where. */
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
	};
	return known[error];
}

/** One sign-in under way, from what the server shows to its end. */
export function SignIn({
	signing,
	provider,
	name,
	focus,
	onRestart,
}: {
	signing: SigningIn;
	provider: ModelProvider | undefined;
	/** What the provider is called on the page. */
	name: string;
	/** The person just started it. */
	focus: boolean;
	/** Starts the same sign-in again. */
	onRestart(way: string, replaces: string | null): void;
}) {
	const say = useWords(all);
	const said = useWords(failures);
	const { sign_in: signIn, offline, listening } = signing;
	const { id, status, show, ask, paste, rejected, error } = signIn;
	const way = provider?.ways.find((w) => w.id === signIn.way);
	const code = show?.code;
	const title = `sign-in-${id}`;
	const heading = useRef<HTMLHeadingElement>(null);
	/** What could not be done about it. */
	const [failed, setFailed] = useState<string>();
	const [copied, setCopied] = useState<string>();

	useEffect(() => {
		if (focus) heading.current?.focus();
	}, [focus]);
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
	useEffect(() => {
		if (rejected) announce(say.rejected);
	}, [rejected, say]);

	const attempt = (done: Promise<unknown>) => {
		setFailed(undefined);
		return done.catch((cause) => setFailed(said[failureOf(cause)]));
	};
	const copy = (text: string) =>
		navigator.clipboard.writeText(text).then(
			() => {
				setCopied(text);
				announce(say.copied);
			},
			() => setFailed(say.notCopied),
		);

	return (
		<section className={look.signIn} aria-labelledby={title} data-status={status}>
			<header>
				<h4 id={title} ref={heading} tabIndex={-1}>
					{name}
				</h4>
				{(status === "failed" || status === "expired") && (
					<IconButton
						icon="renew"
						label={say.retry}
						aria-describedby={title}
						onClick={() => {
							void forgetModelSignIn(id);
							onRestart(signIn.way, signIn.replaces);
						}}
					/>
				)}
				<IconButton
					icon="close"
					label={ended ? say.close : say.cancel}
					aria-describedby={title}
					onClick={() => void attempt(ended ? forgetModelSignIn(id) : cancelModelSignIn(id))}
				/>
			</header>
			{signIn.replaces && <p className={look.quiet}>{say.again}</p>}
			{offline && status === "working" && <Notice tone="warning">{say.offline}</Notice>}
			{status === "working" && (
				<>
					{way?.setting && <SettingNote setting={way.setting} />}
					{reaching && <Waiting long={{ after: SLOW_MS, words: say.slow }}>{say.contacting}</Waiting>}
					{!reaching && show && (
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
							<div className={look.actions}>
								<Button kind="main" aria-label={say.open} onClick={() => void attempt(openLink(show.url))}>
									<Icon name="external" />
									{say.openShort}
								</Button>
								<IconButton
									icon={copied === show.url ? "check" : "copy"}
									label={say.copyLink}
									onClick={() => void copy(show.url)}
								/>
							</div>
							{show.instructions && !code && (
								<p className={look.quiet}>
									{say.says} <span lang="en">{show.instructions}</span>
								</p>
							)}
							{show.returns_to &&
								(listening ? (
									// The provider's page is the person's to finish: nothing says it is taking long.
									<Waiting long={false}>{say.comeBack}</Waiting>
								) : (
									<p>{say.notLoading}</p>
								))}
						</>
					)}
					{rejected && (
						<Notice tone="warning" icon="warning">
							{say.rejected}
						</Notice>
					)}
					{ask ? (
						<Question key={ask.message} id={id} ask={ask} attempt={attempt} />
					) : paste && show ? (
						<Paste
							id={id}
							hint={show.returns_to ? (listening ? say.pasteFallback : undefined) : say.pasteAddress}
							attempt={attempt}
						/>
					) : (
						!reaching && show && <Waiting long={false}>{code ? say.waiting : say.checking}</Waiting>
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
			{failed && <Notice tone="warning">{failed}</Notice>}
		</section>
	);
}

type Attempt = (done: Promise<unknown>) => Promise<unknown>;

/** What omp asks: a key, an address, a code, or something it says in its own words. */
function Question({
	id,
	ask,
	attempt,
}: {
	id: string;
	ask: NonNullable<SigningIn["sign_in"]["ask"]>;
	attempt: Attempt;
}) {
	const say = useWords(all);
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const words = ask.message.toLowerCase();
	const known = words.includes("email address")
		? say.email
		: words.includes("sent to your email")
			? say.emailCode
			: words.includes("authenticator")
				? say.authenticator
				: undefined;
	const label = ask.secret ? say.key : (known ?? say.answer);
	const empty = !typed.trim() && !ask.allowEmpty;
	const answer = async (event: FormEvent) => {
		event.preventDefault();
		if (empty || busy) return;
		setBusy(true);
		const given = typed;
		// Not kept once given: it can be a key.
		setTyped("");
		await attempt(tellModelSignIn(id, { answer: given }));
		setBusy(false);
	};
	return (
		<form className={look.form} onSubmit={answer}>
			{(known || ask.secret) && <p>{known ?? say.keyHere}</p>}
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
