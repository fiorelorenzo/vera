import { type Access, type AccessNote, cancelSignIn, type Failure, signIn } from "@vera/client";
import { announce, Button, Notice, useWords, words } from "@vera/ui";
import { useEffect, useRef, useState } from "react";
import { failureOf, failures } from "./failures";
import look from "./SignIn.module.css";
import { useShown } from "./shown";

const all = words({
	it: {
		title: "Vera",
		what: "Accedi dal browser con il tuo account.",
		sign: "Accedi",
		waiting: "Continua nel browser",
		waitingMore: "Accedi nella pagina che si è aperta: poi torni qui da solo.",
		again: "Apri di nuovo il browser",
		back: "Annulla",
		entering: "Accesso in corso…",
		ended:
			"L'accesso di questo dispositivo è terminato, da un altro dispositivo o perché scaduto. La copia delle conversazioni è stata cancellata: accedi di nuovo per riaverle.",
		kept: "L'accesso di questo dispositivo è terminato, ma alcuni messaggi non erano partiti: restano qui. Accedi con lo stesso account per inviarli.",
		offline:
			"Il server non ha risposto al ritorno dal browser. Controlla la connessione, poi apri di nuovo il browser.",
		expired: "Il ritorno dal browser non era più valido. Apri di nuovo il browser e rifai l'accesso.",
	},
	en: {
		title: "Vera",
		what: "Sign in with your account in the browser.",
		sign: "Sign in",
		waiting: "Continue in the browser",
		waitingMore: "Sign in on the page that opened: you come back here by yourself.",
		again: "Open the browser again",
		back: "Cancel",
		entering: "Signing in…",
		ended:
			"This device is no longer signed in, ended from another device or by time. Its copy of the conversations was erased: sign in again to have them back.",
		kept: "This device is no longer signed in, but some messages had not left: they stay here. Sign in with the same account to send them.",
		offline: "The server did not answer on the way back from the browser. Check your connection, then open it again.",
		expired: "The way back from the browser was no longer valid. Open the browser again and sign in.",
	},
});

/** The way in: one button, then the wait for the browser. */
export function SignIn({ access }: { access: Exclude<Access, { is: "signed_in" | "stopped" }> }) {
	const say = useWords(all);
	const said = useWords(failures);
	const shown = useShown();
	const [failed, setFailed] = useState<Failure>();
	const [opening, setOpening] = useState(false);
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
	const noted = (note: AccessNote) => (note === "later" || note === "failed" ? said[note] : say[note]);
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

	return (
		<main className={look.way}>
			<h1 ref={heading} tabIndex={-1}>
				{step === "waiting" ? say.waiting : step === "entering" ? say.entering : say.title}
			</h1>
			{step === "signed_out" && <p>{say.what}</p>}
			{step === "waiting" && <p>{say.waitingMore}</p>}
			{why && <Notice tone="warning">{why}</Notice>}
			<div className={look.actions}>
				{step === "signed_out" && (
					<Button kind="main" busy={opening} onClick={open}>
						{say.sign}
					</Button>
				)}
				{step === "waiting" && (
					<>
						<Button kind="main" busy={opening} onClick={open}>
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
