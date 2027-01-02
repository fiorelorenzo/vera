import { type Problem, signOut } from "@vera/client";
import { Button, Dialog, EmptyState, useWords, words } from "@vera/ui";
import { useState } from "react";
import look from "./App.module.css";

/** The core answers from the device: longer than this and it is not going to. */
export const ANSWER_MS = 8000;

/** `broken` is a core that does not answer at all. */
export type Why = Problem | "broken";

const all = words({
	it: {
		brokenTitle: "Vera non risponde",
		broken: "La parte dell'app che conserva le conversazioni non risponde.",
		inUseTitle: "Vera è già aperta",
		inUse: "Un'altra finestra sta usando la copia delle conversazioni. Chiudila, poi riapri questa.",
		signedOutTitle: "Accesso mancante",
		signedOut: "L'accesso di questo dispositivo è terminato.",
		wrongKeyTitle: "La copia non si apre",
		wrongKey: "La copia salvata qui non si apre. Esci e accedi di nuovo: le conversazioni tornano dal server.",
		keychainTitle: "Il portachiavi non risponde",
		keychain: "Il sistema non ha dato la chiave della copia. Sbloccalo, poi riapri Vera.",
		storageTitle: "La copia non si legge",
		storage: "Non è possibile leggere o salvare sul dispositivo. Controlla lo spazio libero, poi riapri Vera.",
		retry: "Riprova",
		leave: "Esci",
		leaveTitle: "Uscire da questo dispositivo?",
		leaveMore:
			"La copia su questo dispositivo viene cancellata: i messaggi mai partiti e le bozze vanno persi. Quello che è sul server resta.",
		keep: "Annulla",
	},
	en: {
		brokenTitle: "Vera is not answering",
		broken: "The part of the app that keeps the conversations does not answer.",
		inUseTitle: "Vera is already open",
		inUse: "Another window is using the copy of the conversations. Close it, then open this one again.",
		signedOutTitle: "Not signed in",
		signedOut: "This device is no longer signed in.",
		wrongKeyTitle: "The copy does not open",
		wrongKey:
			"The copy saved here does not open. Sign out and sign in again: the conversations come back from the server.",
		keychainTitle: "The keychain is not answering",
		keychain: "The system did not give the key of the copy. Unlock it, then open Vera again.",
		storageTitle: "The copy cannot be read",
		storage: "The device cannot read or save. Check the free space, then open Vera again.",
		retry: "Retry",
		leave: "Sign out",
		leaveTitle: "Sign out of this device?",
		leaveMore:
			"The copy on this device is erased: messages that never left and drafts are lost. What is on the server stays.",
		keep: "Cancel",
	},
});

const SAID = {
	broken: "broken",
	in_use: "inUse",
	signed_out: "signedOut",
	wrong_key: "wrongKey",
	keychain: "keychain",
	storage: "storage",
	// None comes from opening the copy: if one does, the core is not answering as it should.
	unknown: "broken",
	too_long: "broken",
	offline: "broken",
} as const satisfies Record<Why, string>;

/** Whether what the core answered is one of its reasons, and not a failure to answer. */
export const reason = (error: unknown): Why =>
	typeof error === "string" && Object.hasOwn(SAID, error) ? (error as Why) : "broken";

/** Nothing can be shown, and why. */
export function Stopped({ why }: { why: Why }) {
	const say = useWords(all);
	const kind = SAID[why];
	// A copy that does not open has no other way out: signing out erases it, and signing in makes a new one.
	const stuck = why === "wrong_key" || why === "storage";
	const [asked, setAsked] = useState(false);
	const [leaving, setLeaving] = useState(false);
	return (
		<main className={look.stopped}>
			<h1 className="unseen">Vera</h1>
			<EmptyState
				failed
				title={say[`${kind}Title`]}
				// The core opens the copy once, when the app starts: loading the page again helps only a page that got no answer.
				{...(kind === "broken" ? { actions: <Button onClick={() => location.reload()}>{say.retry}</Button> } : {})}
				{...(stuck ? { actions: <Button onClick={() => setAsked(true)}>{say.leave}</Button> } : {})}
			>
				{say[kind]}
			</EmptyState>
			<Dialog open={asked} onClose={() => setAsked(false)} title={say.leaveTitle}>
				<p>{say.leaveMore}</p>
				<div className={look.choice}>
					<Button kind="quiet" data-autofocus onClick={() => setAsked(false)}>
						{say.keep}
					</Button>
					<Button
						kind="main"
						busy={leaving}
						onClick={() => {
							setLeaving(true);
							signOut()
								.catch(() => {})
								.finally(() => setLeaving(false));
						}}
					>
						{say.leave}
					</Button>
				</div>
			</Dialog>
		</main>
	);
}
