import type { Work } from "@vera/client";
import { announce, Button, Dots, Icon, useFormats, useWords, words } from "@vera/ui";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { useLive } from "./context";
import look from "./Offer.module.css";
import { visible } from "./parts";
import { useStill } from "./still";

const all = words({
	it: {
		three: (date: string) => `Hai detto sì tre volte. Posso non chiedertelo fino al ${date}.`,
		change: "Qualsiasi modifica a",
		where: (agent: string, folder: string, computer: string | undefined) =>
			computer ? `Vale per ${agent}, in ${folder} su ${computer}` : `Vale per ${agent}, in ${folder}`,
		same: "Se cambia il codice della cartella, te lo richiedo.",
		back: "La regola si toglie quando vuoi in Impostazioni, Permessi.",
		yes: "Lascia passare",
		no: "Chiedi ancora",
		given: "Hai creato una regola. Le regole stanno in Impostazioni, Permessi.",
		declined: "Continuo a chiedere.",
		theirs: "Decide chi ha avviato il lavoro.",
		early: "La scheda si era appena mossa: premi di nuovo.",
		onWay: "Invio della risposta",
		offline: "La risposta parte quando torna la connessione.",
		refused: "La risposta non è stata accettata.",
		notSaved: "La risposta non è stata salvata sul dispositivo. Riprova.",
	},
	en: {
		three: (date: string) => `You said yes three times. I can stop asking until ${date}.`,
		change: "Any change to",
		where: (agent: string, folder: string, computer: string | undefined) =>
			computer ? `For ${agent}, in ${folder} on ${computer}` : `For ${agent}, in ${folder}`,
		same: "If the code in the folder changes, I'll ask again.",
		back: "You can remove the rule any time in Settings, Permissions.",
		yes: "Let it pass",
		no: "Keep asking",
		given: "You made a rule. Rules are in Settings, Permissions.",
		declined: "I'll keep asking.",
		theirs: "Who gave the work decides.",
		early: "The card had just moved: press again.",
		onWay: "Sending the answer",
		offline: "The answer leaves when the connection is back.",
		refused: "The answer was not accepted.",
		notSaved: "The answer was not saved on the device. Try again.",
	},
});

type Offer = Extract<Work, { did: "offer" }>;

/**
 * The rule proposed after the same yes three times: what it would cover, in full, and until when, before the person
 * gives it. Once answered it is a line.
 */
export function OfferLine({ work }: { work: Offer }) {
	const say = useWords(all);
	const format = useFormats();
	const live = useLive();
	const [chose, setChose] = useState<boolean>();
	const [failed, setFailed] = useState(false);
	const onWay = live.sending.has(work.request);
	const refused = live.refused.has(work.request);
	const offer = useRef<HTMLDivElement>(null);
	// It comes as the card above folds away and the page moves: a press then was meant for something else.
	const still = useStill(offer);
	const line = useRef<HTMLParagraphElement>(null);
	const three = say.three(format.day(work.until));
	// A refusal gives the buttons back.
	useEffect(() => {
		if (refused) setChose(undefined);
	}, [refused]);
	const waiting = work.given === null && live.yours;
	useEffect(() => {
		if (waiting) announce(three);
	}, [waiting, three]);
	// The buttons that had the focus are gone: reading goes on from the line that took their place.
	useEffect(() => {
		if (work.given !== null && chose !== undefined) line.current?.focus();
	}, [work.given, chose]);

	if (work.given !== null)
		return (
			<p ref={line} tabIndex={-1} className={look.line}>
				<Icon name={work.given ? "shield" : "hand"} />
				<span>{work.given ? say.given : say.declined}</span>
			</p>
		);

	const answer = (event: MouseEvent, given: boolean) => {
		if (chose !== undefined || onWay || !still.accepts(event)) return;
		setChose(given);
		setFailed(false);
		live.actions.answerOffer(work.request, given).catch(() => {
			setChose(undefined);
			setFailed(true);
		});
	};
	const act = work.act.act === "command" ? work.act.line : work.act.file;
	const busy = onWay || chose !== undefined;
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: not a control, it only watches where a press begins
		<div ref={offer} className={look.offer} onPointerDownCapture={still.onPointerDownCapture}>
			<p>
				<Icon name="shield" />
				<strong>{three}</strong>
			</p>
			{work.act.act === "change" && <p className={look.kind}>{say.change}</p>}
			<code>{visible(act)}</code>
			<p className={look.kind}>
				{`${say.where(live.agent, visible(work.folder), live.computer)}.`}
				{work.act.act === "command" && ` ${say.same}`}
				{` ${say.back}`}
			</p>
			{live.yours ? (
				<div className={look.choice}>
					<Button
						kind="quiet"
						busy={busy && chose === false}
						aria-disabled={busy || undefined}
						onClick={(event) => answer(event, false)}
					>
						{say.no}
					</Button>
					<Button
						busy={busy && chose === true}
						aria-disabled={busy || undefined}
						onClick={(event) => answer(event, true)}
					>
						{say.yes}
					</Button>
				</div>
			) : (
				<p className={look.kind}>{say.theirs}</p>
			)}
			<p role="status" className={look.status}>
				{still.early ? say.early : ""}
				{onWay ? (live.offline ? say.offline : say.onWay) : ""}
				{onWay && chose === undefined && (
					<>
						{" "}
						<Dots />
					</>
				)}
				{refused ? say.refused : ""}
				{failed ? say.notSaved : ""}
			</p>
		</div>
	);
}
