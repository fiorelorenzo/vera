import { type Access, type AccessNote, cancelSignIn, type Failure, signIn } from "@vera/client";
import { announce, Button, Face, type Mood, Notice, useWords, words } from "@vera/ui";
import { useEffect, useRef, useState } from "react";
import { failureOf, failures } from "./failures";
import look from "./SignIn.module.css";
import { useShown } from "./shown";

const all = words({
	it: {
		title: "Il tuo primo agente ti aspetta",
		what: "Accedi dal browser con il tuo account.",
		sign: "Accedi",
		waiting: "Continua nel browser",
		waitingMore: "Accedi nella pagina che si è aperta: poi torni qui da solo.",
		again: "Apri di nuovo il browser",
		back: "Annulla",
		entering: "Accesso in corso…",
		ended:
			"L'accesso è terminato da un altro dispositivo o è scaduto, e la copia su questo dispositivo è stata cancellata.",
		kept: "L'accesso di questo dispositivo è terminato, ma alcuni messaggi non erano partiti: restano qui. Accedi con lo stesso account per inviarli.",
		offline:
			"Il server non ha risposto al ritorno dal browser. Controlla la connessione, poi apri di nuovo il browser.",
		expired: "Il ritorno dal browser non era più valido. Apri di nuovo il browser e rifai l'accesso.",
	},
	en: {
		title: "Your first agent is waiting",
		what: "Sign in with your account in the browser.",
		sign: "Sign in",
		waiting: "Continue in the browser",
		waitingMore: "Sign in on the page that opened: you come back here by yourself.",
		again: "Open the browser again",
		back: "Cancel",
		entering: "Signing in…",
		ended: "Your access was ended from another device or ran out, and the copy on this device was erased.",
		kept: "This device is no longer signed in, but some messages had not left: they stay here. Sign in with the same account to send them.",
		offline: "The server did not answer on the way back from the browser. Check your connection, then open it again.",
		expired: "The way back from the browser was no longer valid. Open the browser again and sign in.",
	},
});

export type Outside = Exclude<Access, { is: "signed_in" | "stopped" }>;

/* Where the button is, under the face. */
const TO_THE_BUTTON = [0, 0.9] as const;

/**
 * The way in: one button, then the wait for the browser. The one who greets is alive at every step: curious while the
 * person is in the browser, busy while they come in, sorry when something failed. `arriving`: they are in, and it
 * says so with a hop as the screen leaves for Today.
 */
export function SignIn({ access, arriving, onArrived }: { access: Outside; arriving: boolean; onArrived(): void }) {
	const say = useWords(all);
	const said = useWords(failures);
	const shown = useShown();
	const [failed, setFailed] = useState<Failure>();
	const [opening, setOpening] = useState(false);
	/** The step whose button has the pointer or the focus, for the face to look at it. A button that goes away says
	 * nothing, so it is remembered with its step. */
	const [hovered, setHovered] = useState<Outside["is"]>();
	const [focused, setFocused] = useState<Outside["is"]>();
	const open = () => {
		setFailed(undefined);
		setOpening(true);
		signIn(shown()).then(
			() => setOpening(false),
			(error) => {
				setOpening(false);
				setFailed(failureOf(error));
			},
		);
	};

	const note = access.is === "entering" ? null : access.note;
	const noted = (note: AccessNote) =>
		note === "later" || note === "failed" || note === "keychain" ? said[note] : say[note];
	const why = failed ? said[failed] : note ? noted(note) : undefined;
	useEffect(() => {
		if (why) announce(why);
	}, [why]);

	const heading = useRef<HTMLHeadingElement>(null);
	const step = access.is;
	// The focus follows from one step to the next, and stays on what is said.
	const first = useRef(true);
	useEffect(() => {
		if (first.current) first.current = false;
		else if (step !== "signed_out") heading.current?.focus();
	}, [step]);

	let mood: Mood | undefined;
	if (arriving) mood = "glad";
	else if (why) mood = "sorry";
	else if (step === "waiting") mood = "curious";
	else if (step === "entering") mood = "busy";

	/* The face looks at what the person is about to press. */
	const attends = {
		onPointerEnter: () => setHovered(step),
		onPointerLeave: () => setHovered(undefined),
		onFocus: () => setFocused(step),
		onBlur: () => setFocused(undefined),
	};

	return (
		<main
			className={arriving ? `${look.way} ${look.arriving}` : look.way}
			aria-hidden={arriving || undefined}
			inert={arriving}
			onAnimationEnd={(event) => {
				/* The screen itself has left, not one of the things on it that came in. */
				if (arriving && event.target === event.currentTarget) onArrived();
			}}
		>
			<Face
				look={{ colour: "yellow", character: "pebble" }}
				size="hero"
				lively
				mood={mood}
				gaze={(hovered === step || focused === step) && !arriving ? TO_THE_BUTTON : undefined}
			/>
			<h1 ref={heading} tabIndex={-1}>
				{step === "waiting" ? say.waiting : step === "entering" ? say.entering : say.title}
			</h1>
			{step === "signed_out" && <p>{say.what}</p>}
			{step === "waiting" && <p>{say.waitingMore}</p>}
			{why && <Notice tone="warning">{why}</Notice>}
			<div className={look.actions}>
				{step === "signed_out" && (
					<Button {...attends} className={look.enter ?? ""} busy={opening} onClick={open}>
						{say.sign}
					</Button>
				)}
				{step === "waiting" && (
					<>
						<Button {...attends} kind="main" busy={opening} onClick={open}>
							{say.again}
						</Button>
						<Button
							kind="quiet"
							onClick={() => {
								setFailed(undefined);
								void cancelSignIn();
							}}
						>
							{say.back}
						</Button>
					</>
				)}
			</div>
		</main>
	);
}
