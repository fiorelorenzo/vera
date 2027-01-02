/**
 * The way in on the person's own machine, with no account to make: their name the first time, then one press. Anywhere
 * else it is `SignIn`.
 */
import { type Access, enterAsOwner, type Failure, type Owner, owner } from "@vera/client";
import { announce, Button, Face, Field, LanguageContext, Notice, useWords, words } from "@vera/ui";
import { type FormEvent, useContext, useEffect, useState } from "react";
import { failureOf, failures } from "./failures";
import { SignIn } from "./SignIn";
import look from "./Welcome.module.css";

const all = words({
	it: {
		starting: "Vera si sta avviando…",
		long: "Se non parte, riavvia il computer.",
		ask: "Come ti chiami?",
		name: "Il tuo nome",
		start: "Inizia",
		back: "Rieccoti",
		enter: "Entra come {name}",
		without:
			"Senza account Vera vive solo su questo computer: non la trovi dal telefono o da altri computer, non puoi invitare nessuno e, se perdi il computer, perdi anche le chat.",
		ended: "L'accesso era terminato e la copia su questo computer è stata cancellata: la ritrovi entrando.",
		kept: "Alcuni messaggi non erano partiti: restano qui e partono quando entri.",
	},
	en: {
		starting: "Vera is starting…",
		long: "If it does not start, restart the computer.",
		ask: "What is your name?",
		name: "Your name",
		start: "Start",
		back: "Welcome back",
		enter: "Sign in as {name}",
		without:
			"Without an account, Vera lives on this computer only: not on your phone or other computers, nobody can be invited, and if the computer is lost, so are your chats.",
		ended: "Your access had ended and the copy on this computer was erased: signing in brings it back.",
		kept: "Some messages had not left: they stay here and leave once you are in.",
	},
});

/** How often a server that is still starting is asked again, and when that is said to take long. */
const AGAIN_MS = 1000;
const LONG_MS = 30_000;

type Out = Exclude<Access, { is: "signed_in" | "stopped" }>;

/** `onEntering` is told true when the person presses to get in this way, and false when that did not work. */
export function Welcome({ access, onEntering }: { access: Out; onEntering(entering: boolean): void }) {
	const [who, setWho] = useState<Owner>();
	useEffect(() => {
		let live = true;
		let timer = 0;
		const ask = () =>
			owner().then(
				(found) => {
					if (!live) return;
					setWho(found);
					if (found.is === "starting") timer = window.setTimeout(ask, AGAIN_MS);
				},
				() => live && setWho({ is: "absent" }),
			);
		void ask();
		return () => {
			live = false;
			window.clearTimeout(timer);
		};
	}, []);
	if (!who) return null;
	if (who.is === "absent") return <SignIn access={access} />;
	return <Own who={who} note={access.is === "entering" ? null : access.note} onEntering={onEntering} />;
}

function Own({
	who,
	note,
	onEntering,
}: {
	who: Exclude<Owner, { is: "absent" }>;
	note: Extract<Out, { note: unknown }>["note"];
	onEntering(entering: boolean): void;
}) {
	const say = useWords(all);
	const said = useWords(failures);
	const language = useContext(LanguageContext);
	const [typed, setTyped] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<Failure>();
	const [long, setLong] = useState(false);
	const starting = who.is === "starting";
	useEffect(() => {
		if (!starting) return;
		const timer = window.setTimeout(() => setLong(true), LONG_MS);
		return () => window.clearTimeout(timer);
	}, [starting]);
	const name = typed ?? (who.is === "new" ? who.suggested : "");

	const enter = (event: FormEvent) => {
		event.preventDefault();
		const called = who.is === "new" ? name.trim() : null;
		if (busy || called === "") return;
		setBusy(true);
		setFailed(undefined);
		onEntering(true);
		enterAsOwner(called, language).catch((error) => {
			onEntering(false);
			setFailed(failureOf(error));
			setBusy(false);
		});
	};

	const noted = note === "ended" || note === "kept" ? say[note] : undefined;
	const why = failed ? said[failed] : noted;
	useEffect(() => {
		if (why) announce(why);
	}, [why]);

	const title = starting ? say.starting : who.is === "new" ? say.ask : say.back;
	return (
		<main className={look.way}>
			<Face look={{ colour: "sand", character: "pebble" }} state={starting ? "asleep" : "ready"} size="hero" />
			<h1>{title}</h1>
			{starting && long && <p>{say.long}</p>}
			{why && <Notice tone="warning">{why}</Notice>}
			{who.is !== "starting" && (
				<form className={look.actions} onSubmit={enter}>
					{who.is === "new" && (
						<Field
							label={say.name}
							value={name}
							onChange={setTyped}
							maxLength={100}
							autoComplete="name"
							autoFocus
							onFocus={(event) => event.target.select()}
						/>
					)}
					<Button type="submit" kind="main" busy={busy} disabled={who.is === "new" && !name.trim()}>
						{who.is === "new" ? say.start : say.enter.replace("{name}", who.name)}
					</Button>
				</form>
			)}
			{who.is === "new" && <p className={look.without}>{say.without}</p>}
		</main>
	);
}
