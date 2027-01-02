/**
 * The way in on the person's own machine, with no account to make: their name the first time, then one press. Anywhere
 * else it is `SignIn`.
 */
import { enterAsOwner, type Failure, type Owner, owner } from "@vera/client";
import {
	announce,
	Button,
	Field,
	LanguageContext,
	type Mood,
	Notice,
	useWaiting,
	useWords,
	Waiting,
	words,
} from "@vera/ui";
import { type FormEvent, useContext, useEffect, useState } from "react";
import { failureOf, failures } from "./failures";
import { type Outside, SignIn } from "./SignIn";
import { useAttention, Way } from "./Way";
import look from "./Way.module.css";

const all = words({
	it: {
		starting: "Vera si sta avviando…",
		opening: "Apro Vera",
		soon: "Può volerci qualche secondo",
		shut: "Vera non si apre",
		restart: "Riavvia il Mac per farla ripartire.",
		ask: "Come ti chiami?",
		name: "Il tuo nome",
		start: "Entra",
		back: "Rieccoti",
		enter: "Entra come {name}",
		without: "Niente account. Resta tutto su questo Mac: niente telefono, team o copia se si rompe.",
		ended: "L'accesso era terminato e la copia su questo Mac è stata cancellata: la ritrovi entrando.",
		kept: "Alcuni messaggi non erano partiti: restano qui e partono quando entri.",
	},
	en: {
		starting: "Vera is starting…",
		opening: "Opening Vera",
		soon: "It can take a few seconds",
		shut: "Vera does not open",
		restart: "Restart the Mac to start it again.",
		ask: "What is your name?",
		name: "Your name",
		start: "Enter",
		back: "Welcome back",
		enter: "Sign in as {name}",
		without: "No account. Everything stays on this Mac: no phone, no team, no copy if it breaks.",
		ended: "Your access had ended and the copy on this Mac was erased: signing in brings it back.",
		kept: "Some messages had not left: they stay here and leave once you are in.",
	},
});

/** How often a server that does not answer is asked again, and after how long it is said not to open. */
const AGAIN_MS = 1000;
const LONG_MS = 30_000;

type Props = {
	access: Outside;
	/** As in `Way`. */
	arriving: boolean;
	onArrived(): void;
	/** Told true when the person presses to get in on their own machine, and false when that did not work. */
	onEntering(entering: boolean): void;
};

export function Welcome({ access, arriving, onArrived, onEntering }: Props) {
	const say = useWords(all);
	const [who, setWho] = useState<Owner>();
	const asking = useWaiting(!who);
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
	if (asking)
		return (
			<Way arriving={false} onArrived={onArrived} mood="busy" attending={false}>
				<Waiting className={look.said ?? ""}>{say.opening}</Waiting>
			</Way>
		);
	if (!who) return null;
	if (who.is === "absent") return <SignIn access={access} arriving={arriving} onArrived={onArrived} />;
	const note = access.is === "entering" ? null : access.note;
	return <Own who={who} note={note} arriving={arriving} onArrived={onArrived} onEntering={onEntering} />;
}

function Own({
	who,
	note,
	arriving,
	onArrived,
	onEntering,
}: Omit<Props, "access"> & {
	who: Exclude<Owner, { is: "absent" }>;
	note: Extract<Outside, { note: unknown }>["note"];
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
	const { attending, attends } = useAttention(who.is);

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

	let title = who.is === "new" ? say.ask : say.back;
	if (starting) title = long ? say.shut : say.starting;
	let mood: Mood | undefined;
	if (why || (starting && long)) mood = "sorry";
	else if (starting || busy) mood = "busy";
	return (
		<Way arriving={arriving} onArrived={onArrived} mood={mood} attending={attending}>
			<h1>{title}</h1>
			{/* Said as the name is asked: what one goes without, not as a warning. */}
			{who.is === "new" && <p>{say.without}</p>}
			{/* It says by itself that it does not open, so the line says nothing of being long. */}
			{starting && !long && (
				<Waiting long={false} className={look.said ?? ""}>
					{say.soon}
				</Waiting>
			)}
			{starting && long && <p>{say.restart}</p>}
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
					<Button {...attends} type="submit" kind="main" busy={busy} disabled={who.is === "new" && !name.trim()}>
						{who.is === "new" ? say.start : say.enter.replace("{name}", who.name)}
					</Button>
				</form>
			)}
		</Way>
	);
}
