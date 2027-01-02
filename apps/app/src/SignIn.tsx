/**
 * The way in with an account, inside the app: with an outside account such as Google, or with six numbers by mail; a
 * name only for somebody new, and a fingerprint kept on this device for the next time. The browser opens only where
 * the system's own window is needed, and brings the person straight back.
 */
import {
	type Access,
	askNumbers,
	cancelSignIn,
	comeBack,
	type Entrance,
	entrance,
	type Failure,
	forgetInvitation,
	forgetNumbers,
	nameNewcomer,
	readPage,
	signIn,
	signInOutside,
	typeNumbers,
} from "@vera/client";
import {
	announce,
	Button,
	CodeField,
	Field,
	Icon,
	IconButton,
	LanguageContext,
	type Mood,
	Notice,
	useWaiting,
	useWords,
	Waiting,
	words,
} from "@vera/ui";
import { type FormEvent, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from "react";
import { failureOf, failures } from "./failures";
import google from "./google.svg";
import { useInvitation } from "./invitation";
import { useShown } from "./shown";
import { useAttention, Way } from "./Way";
import look from "./Way.module.css";

const all = words({
	it: {
		title: "Crea il tuo account",
		waits: "Il tuo primo agente ti aspetta.",
		back_in: "Rientra",
		hello: "Rieccoti, {name}",
		invited: "{by} ti ha invitato in",
		invitedAccount: "Ti hanno invitato in Vera.",
		team: "Il team vede i lavori di {team}. Chat e password restano solo tue.",
		outside: "Continua con {provider}",
		or: "oppure",
		mail: "La tua mail",
		next: "Continua",
		nothing: "Questo server non manda mail e non ha Google: da qui non si può entrare.",
		without: "Prova senza account",
		withoutMore: "Resta tutto su questo Mac: niente telefono, team o copia se si rompe.",
		check: "Controlla la mail",
		sentTo: "Abbiamo mandato 6 numeri a",
		numbers: "I 6 numeri",
		fill: "Se il dispositivo lo permette, si compilano da soli.",
		resend: "Non è arrivata? Rimandala",
		resendIn: "Puoi rimandarla tra {n} s",
		resent: "Mandata di nuovo.",
		lost: "Non hai più la mail? Usa un codice",
		privacy: "Privacy",
		terms: "Termini",
		address: "Cambia indirizzo",
		ask: "Come ti chiami?",
		askMore: "Così i tuoi agenti sanno come salutarti.",
		name: "Il tuo nome",
		enter: "Entra",
		finger: "Entra con l'impronta",
		useMail: "Usa la mail",
		waiting: "Continua nel browser",
		waitingMore: "Fai quello che chiede la pagina che si è aperta: poi torni qui da solo.",
		again: "Apri di nuovo il browser",
		cancel: "Annulla",
		back: "Indietro",
		leave: "Lascia l'invito",
		left: "Hai lasciato l'invito. Se cambi idea, riapri il link nella mail.",
		entering: "Accesso in corso…",
		retry: "Riprova",
		asking: "Chiedo al server come si entra",
		checking: "Controllo l'accesso",
		ended:
			"L'accesso è terminato da un altro dispositivo o è scaduto, e la copia su questo dispositivo è stata cancellata.",
		kept: "L'accesso di questo dispositivo è terminato, ma alcuni messaggi non erano partiti: restano qui. Entra con lo stesso account per inviarli.",
		offline:
			"Il server non ha risposto al ritorno dal browser. Controlla la connessione, poi apri di nuovo il browser.",
		expired: "Il ritorno dal browser non era più valido. Apri di nuovo il browser.",
	},
	en: {
		title: "Create your account",
		waits: "Your first agent is waiting.",
		back_in: "Get back in",
		hello: "Welcome back, {name}",
		invited: "{by} invited you to",
		invitedAccount: "You are invited to Vera.",
		team: "The team sees the work of {team}. Chats and passwords stay yours.",
		outside: "Continue with {provider}",
		or: "or",
		mail: "Your email",
		next: "Continue",
		nothing: "This server sends no mail and has no Google: nobody can get in from here.",
		without: "Try without an account",
		withoutMore: "Everything stays on this Mac: no phone, no team, no copy if it breaks.",
		check: "Check your mail",
		sentTo: "We sent 6 numbers to",
		numbers: "The 6 numbers",
		fill: "Where your device allows, they fill by themselves.",
		resend: "Did not arrive? Send it again",
		resendIn: "You can send it again in {n} s",
		resent: "Sent again.",
		lost: "No mailbox any more? Use a code",
		privacy: "Privacy",
		terms: "Terms",
		address: "Change address",
		ask: "What is your name?",
		askMore: "So that your agents know how to greet you.",
		name: "Your name",
		enter: "Enter",
		finger: "Sign in with your fingerprint",
		useMail: "Use your mail",
		waiting: "Continue in the browser",
		waitingMore: "Do what the page that opened asks: you come back here by yourself.",
		again: "Open the browser again",
		cancel: "Cancel",
		back: "Back",
		leave: "Leave the invitation",
		left: "You left the invitation. If you change your mind, open the link in the mail again.",
		entering: "Signing in…",
		retry: "Retry",
		asking: "Asking the server how to get in",
		checking: "Checking your sign-in",
		ended: "Your access was ended from another device or ran out, and the copy on this device was erased.",
		kept: "This device is no longer signed in, but some messages had not left: they stay here. Get in with the same account to send them.",
		offline: "The server did not answer on the way back from the browser. Check your connection, then open it again.",
		expired: "The way back from the browser was no longer valid. Open the browser again.",
	},
});

/** How long before the numbers can be sent again. */
const RESEND_S = 30;

export type Outside = Exclude<Access, { is: "signed_in" | "stopped" }>;

/** What opened the browser, to open it again. */
type Opened = "outside" | "finger" | "code";

const OPEN = { outside: signInOutside, finger: signIn, code: comeBack };

type Step = "waiting" | "entering" | "name" | "numbers" | "finger" | "start";

/**
 * The one who greets is alive at every step: curious while the person is in the browser, busy while they come in,
 * sorry when something failed. `arriving` as in `Way`. `without` is offered where this computer can also be used with
 * no account.
 */
export function SignIn({
	access,
	arriving,
	onArrived,
	without,
}: {
	access: Outside;
	arriving: boolean;
	onArrived(): void;
	without?: (() => void) | undefined;
}) {
	const say = useWords(all);
	const said = useWords(failures);
	const shown = useShown();
	const language = useContext(LanguageContext);
	const [door, setDoor] = useState<Entrance>();
	const [email, setEmail] = useState("");
	const [sent, setSent] = useState<string>();
	const [newcomer, setNewcomer] = useState(false);
	const [code, setCode] = useState("");
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<Failure>();
	const [byMail, setByMail] = useState(false);
	/** An invitation was left here: where it is found again is said. */
	const [left, setLeft] = useState(false);
	const [wait, setWait] = useState(0);
	const opened = useRef<Opened>(undefined);

	const signedOut = access.is === "signed_out";
	const invited = access.is === "signed_out" && access.invited;

	const load = useCallback(() => {
		setFailed(undefined);
		entrance().then(
			(found) => {
				setDoor(found);
				if (found.numbers_sent_to) setSent(found.numbers_sent_to);
			},
			(error) => setFailed(failureOf(error)),
		);
	}, []);
	useEffect(() => {
		if (signedOut) load();
	}, [signedOut, load]);
	const { invite, unread } = useInvitation(invited);
	useEffect(() => {
		if (invite) setEmail(invite.email);
	}, [invite]);
	useEffect(() => {
		if (wait <= 0) return;
		const timer = window.setTimeout(() => setWait((left) => left - 1), 1000);
		return () => window.clearTimeout(timer);
	}, [wait]);

	let step: Step = "start";
	if (access.is === "waiting") step = "waiting";
	else if (access.is === "entering") step = "entering";
	else if (access.is === "naming" || (sent && newcomer)) step = "name";
	else if (sent) step = "numbers";
	else if (door?.finger && !byMail && !invite) step = "finger";

	/** Runs one thing asked of the core, and says why it did not work. */
	const run = async (what: () => Promise<unknown>) => {
		if (busy) return;
		setBusy(true);
		setFailed(undefined);
		try {
			await what();
		} catch (error) {
			const why = failureOf(error);
			setFailed(why);
			// What was typed stays, on the step where it is corrected, also when the name was already asked.
			if (why === "wrong_numbers" || why === "numbers_over") setNewcomer(false);
			if (why === "numbers_over") setWait(0);
		}
		setBusy(false);
	};

	const send = (to: string) =>
		run(async () => {
			await askNumbers(to, language);
			if (to === sent) announce(say.resent);
			setSent(to);
			setCode("");
			setNewcomer(false);
			setWait(RESEND_S);
		});
	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (email.trim()) void send(email.trim());
	};
	const typed = (value: string) => {
		setCode(value);
		setFailed(undefined);
		if (value.length === 6) void run(async () => setNewcomer(await typeNumbers(value, null)));
	};
	const named = (event: FormEvent) => {
		event.preventDefault();
		if (!name.trim()) return;
		void run(async () => {
			if (access.is === "naming") await nameNewcomer(name.trim());
			else setNewcomer(await typeNumbers(code, name.trim()));
		});
	};
	const browser = (how: Opened) => {
		opened.current = how;
		void run(() => OPEN[how](shown()));
	};
	const back = () => {
		setFailed(undefined);
		setCode("");
		setNewcomer(false);
		setSent(undefined);
		void forgetNumbers();
	};

	const note = access.is === "signed_out" || access.is === "waiting" ? access.note : null;
	// What the browser brought back is said with what to do about the browser.
	const own = note === "ended" || note === "kept" || note === "offline" || note === "expired";
	const noted = own ? say[note] : note ? said[note] : undefined;
	const why = failed ? said[failed] : unread ? said[unread] : noted;
	useEffect(() => {
		if (why) announce(why);
	}, [why]);

	const heading = useRef<HTMLHeadingElement>(null);
	// The focus follows from one step to the next, and stays on what is said. A field of the step takes it itself.
	const first = useRef(true);
	useEffect(() => {
		if (first.current) first.current = false;
		else if (step !== "start" && step !== "numbers" && step !== "name") heading.current?.focus();
	}, [step]);

	// The server says what it offers before anything of it is drawn.
	const asking = useWaiting(signedOut && !door && !failed);

	let mood: Mood | undefined;
	if (why) mood = "sorry";
	else if (step === "waiting") mood = "curious";
	else if (step === "entering" || busy || (signedOut && !door)) mood = "busy";

	const { attending, attends } = useAttention(step);
	const title = {
		waiting: say.waiting,
		entering: say.entering,
		name: say.ask,
		numbers: say.check,
		finger: say.hello.replace("{name}", door?.finger ?? ""),
		start: invite?.team ?? (note === "ended" || note === "kept" ? say.back_in : say.title),
	}[step];
	const ignored = !!without && step === "start";
	const codeError = step === "numbers" && (failed === "wrong_numbers" || failed === "numbers_over");
	// An account made on a server elsewhere: what it does with the person's data is read before. On the person's own
	// machine, where one can go on without, nothing leaves it.
	const online = !without && (door?.outside || door?.mail);

	let under: ReactNode;
	if (step === "waiting") {
		under = (
			<div className={look.actions}>
				{opened.current && (
					<Button {...attends} kind="main" busy={busy} onClick={() => browser(opened.current ?? "outside")}>
						{say.again}
					</Button>
				)}
				<Button
					kind="quiet"
					onClick={() => {
						setFailed(undefined);
						void cancelSignIn();
					}}
				>
					{say.cancel}
				</Button>
			</div>
		);
	} else if (step === "name") {
		under = (
			<form className={look.actions} onSubmit={named}>
				<Field
					label={say.name}
					value={name}
					onChange={setName}
					maxLength={100}
					autoComplete="name"
					required
					autoFocus
				/>
				<Button {...attends} type="submit" kind="main" busy={busy}>
					{say.enter}
				</Button>
			</form>
		);
	} else if (step === "numbers") {
		under = (
			<div className={look.actions}>
				<CodeField
					label={say.numbers}
					value={code}
					onChange={typed}
					busy={busy && code.length === 6}
					error={codeError && why ? why : undefined}
					autoFocus
				/>
				<p className={look.hint}>{say.fill}</p>
				{/* Checked by themselves once: when that did not reach the server, the same ones are sent again by hand. */}
				{failed && !codeError && code.length === 6 && (
					<Button {...attends} kind="main" busy={busy} onClick={() => typed(code)}>
						{say.retry}
					</Button>
				)}
				<Button
					kind="quiet"
					className={look.link ?? ""}
					busy={busy && code.length < 6}
					disabled={wait > 0}
					onClick={() => void send(sent ?? "")}
				>
					{wait > 0 ? say.resendIn.replace("{n}", String(wait)) : say.resend}
				</Button>
				<Button kind="quiet" className={look.link ?? ""} onClick={() => browser("code")}>
					{say.lost}
				</Button>
			</div>
		);
	} else if (step === "finger") {
		under = (
			<div className={look.actions}>
				<Button {...attends} kind="main" busy={busy} onClick={() => browser("finger")}>
					<Icon name="finger" />
					{say.finger}
				</Button>
				<Button kind="quiet" className={look.link ?? ""} onClick={() => setByMail(true)}>
					{say.useMail}
				</Button>
			</div>
		);
	} else if (step === "start") {
		under = door ? (
			<div className={look.actions}>
				{door.outside && (
					<Button className={look.outside ?? ""} onClick={() => browser("outside")}>
						{door.outside === "Google" && <img src={google} alt="" />}
						{say.outside.replace("{provider}", door.outside)}
					</Button>
				)}
				{door.outside && door.mail && <p className={look.or}>{say.or}</p>}
				{door.mail && (
					<form className={look.actions} onSubmit={submit}>
						<Field
							label={say.mail}
							type="email"
							value={email}
							onChange={setEmail}
							maxLength={254}
							autoComplete="email"
							required
						/>
						<Button {...attends} type="submit" kind="main" busy={busy}>
							{say.next}
						</Button>
					</form>
				)}
				{!door.mail && !door.outside && <Notice tone="warning">{say.nothing}</Notice>}
				{invite?.team && <p className={look.hint}>{say.team.replace("{team}", invite.team)}</p>}
				{/* Whoever is kept from new numbers still has the codes, which ask for none. */}
				{(failed === "later" || note === "later") && (
					<Button kind="quiet" className={look.link ?? ""} onClick={() => browser("code")}>
						{say.lost}
					</Button>
				)}
			</div>
		) : failed ? (
			<div className={look.actions}>
				<Button {...attends} kind="main" onClick={load}>
					{say.retry}
				</Button>
			</div>
		) : null;
	}

	return (
		<Way arriving={arriving} onArrived={onArrived} mood={mood} attending={attending}>
			{/* A way back from every step that is not where one starts. */}
			{step === "numbers" && <IconButton icon="back" label={say.address} className={look.back ?? ""} onClick={back} />}
			{step === "name" && (
				<IconButton
					icon="back"
					label={say.back}
					className={look.back ?? ""}
					onClick={() => {
						back();
						if (access.is === "naming") void cancelSignIn();
					}}
				/>
			)}
			{step === "start" && invite && (
				<IconButton
					icon="back"
					label={say.leave}
					className={look.back ?? ""}
					onClick={() => {
						setLeft(true);
						announce(say.left);
						void forgetInvitation();
					}}
				/>
			)}
			{step === "start" && !invite && byMail && door?.finger && (
				<IconButton icon="back" label={say.back} className={look.back ?? ""} onClick={() => setByMail(false)} />
			)}
			{step === "start" && invite?.team && (
				<p className={look.invited}>{say.invited.replace("{by}", invite.by ?? "")}</p>
			)}
			<h1 ref={heading} tabIndex={-1}>
				{title}
			</h1>
			{step === "start" && !invite?.team && !note && <p>{invite ? say.invitedAccount : say.waits}</p>}
			{/* The browser is the person's to finish: nothing says it is taking long, and the buttons are the way out. */}
			{step === "waiting" && (
				<Waiting long={false} className={look.said ?? ""}>
					{say.waitingMore}
				</Waiting>
			)}
			{/* Once the browser is back it cannot be cancelled, only waited for. */}
			{step === "entering" && <Waiting className={look.said ?? ""}>{say.checking}</Waiting>}
			{step === "numbers" && (
				<p>
					{say.sentTo} <strong>{sent}</strong>
				</p>
			)}
			{step === "name" && <p>{say.askMore}</p>}
			{step === "start" && left && !invited && <p>{say.left}</p>}
			{step === "start" && asking && <Waiting className={look.said ?? ""}>{say.asking}</Waiting>}
			{why && !codeError && <Notice tone="warning">{why}</Notice>}
			{under}
			{ignored && (
				<div className={look.actions}>
					<Button kind="quiet" className={look.link ?? ""} onClick={without}>
						{say.without}
					</Button>
					<p className={look.hint}>{say.withoutMore}</p>
				</div>
			)}
			{step === "start" && online && (
				<div className={look.legal}>
					{(["privacy", "terms"] as const).map((page) => (
						<Button
							key={page}
							kind="quiet"
							className={look.link ?? ""}
							onClick={() => void run(() => readPage(page, shown()))}
						>
							{say[page]}
						</Button>
					))}
				</div>
			)}
		</Way>
	);
}
