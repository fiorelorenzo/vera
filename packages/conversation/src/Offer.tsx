import type { Work } from "@vera/client";
import { Button, Dots, Icon, useFormats, useWords, words } from "@vera/ui";
import { useEffect, useState } from "react";
import { useLive } from "./context";
import look from "./Offer.module.css";
import { visible } from "./parts";

const all = words({
	it: {
		three: "Hai detto sì tre volte: se vuoi, non te lo chiedo più.",
		change: "Le modifiche a",
		where: (agent: string, folder: string, computer: string | undefined) =>
			computer ? `Vale per ${agent}, in ${folder} su ${computer}` : `Vale per ${agent}, in ${folder}`,
		until: (date: string) => `fino al ${date}.`,
		same: "Se cambiano gli script che il comando esegue, te lo richiedo.",
		yes: "Lascia passare",
		no: "Chiedi ancora",
		given: (date: string) => `Non te lo chiedo fino al ${date}. La regola è in Impostazioni, Permessi.`,
		declined: "Continuo a chiedere.",
		theirs: "Decide chi ha avviato il lavoro.",
		onWay: "Invio della risposta",
		offline: "La risposta parte quando torna la connessione.",
		refused: "La risposta non è stata accettata.",
		notSaved: "La risposta non è stata salvata sul dispositivo. Riprova.",
	},
	en: {
		three: "You said yes three times. I can stop asking, if you like.",
		change: "Changes to",
		where: (agent: string, folder: string, computer: string | undefined) =>
			computer ? `For ${agent}, in ${folder} on ${computer}` : `For ${agent}, in ${folder}`,
		until: (date: string) => `until ${date}.`,
		same: "If the scripts the command runs change, I'll ask again.",
		yes: "Let it pass",
		no: "Keep asking",
		given: (date: string) => `I won't ask until ${date}. The rule is in Settings, Permissions.`,
		declined: "I'll keep asking.",
		theirs: "Who gave the work decides.",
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
	// A refusal gives the buttons back.
	useEffect(() => {
		if (refused) setChose(undefined);
	}, [refused]);

	if (work.given !== null)
		return (
			<p className={look.line}>
				<Icon name={work.given ? "shield" : "hand"} />
				<span>{work.given ? say.given(format.day(work.until)) : say.declined}</span>
			</p>
		);

	const answer = (given: boolean) => {
		if (chose !== undefined || onWay) return;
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
		<div className={look.offer}>
			<p>
				<Icon name="shield" />
				<strong>{say.three}</strong>
			</p>
			{work.act.act === "change" && <p className={look.kind}>{say.change}</p>}
			<code>{visible(act)}</code>
			<p className={look.kind}>
				{`${say.where(live.agent, visible(work.folder), live.computer)}, ${say.until(format.day(work.until))}`}
				{work.act.act === "command" && ` ${say.same}`}
			</p>
			{live.yours ? (
				<div className={look.choice}>
					<Button
						kind="quiet"
						busy={busy && chose === false}
						aria-disabled={busy || undefined}
						onClick={() => answer(false)}
					>
						{say.no}
					</Button>
					<Button busy={busy && chose === true} aria-disabled={busy || undefined} onClick={() => answer(true)}>
						{say.yes}
					</Button>
				</div>
			) : (
				<p className={look.kind}>{say.theirs}</p>
			)}
			<p role="status" className={look.status}>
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
