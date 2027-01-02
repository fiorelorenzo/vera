/**
 * What the person is told about getting back into their account: a request by mail that waits, a code that was used,
 * a vault still closed, and, until they make them, the codes to keep.
 */
import { type Account, openWays, stopWayBack } from "@vera/client";
import { announce, Button, Dialog, IconButton, Notice, useFormats, useWords, words } from "@vera/ui";
import { useState } from "react";
import { accountless } from "./account";
import { failureOf, failures } from "./failures";
import look from "./Recovery.module.css";
import { useShown } from "./shown";

const all = words({
	it: {
		asked: "Qualcuno ha chiesto di rientrare nel tuo account con la mail. Il link parte il {date}.",
		notMe: "Non sono io",
		sure: "Fermare la richiesta?",
		who: "Chiesta il {date} da {address}",
		block: "Chi l'ha chiesta non potrà richiederla per 24 ore. Se l'hai fatta tu, lascia stare.",
		keep: "Lascia stare",
		confirm: "Ferma",
		stopped: "Richiesta fermata.",
		codeUsed:
			"Il {date} è stato usato un codice di recupero. Se non sei stato tu, controlla i dispositivi e i modi di accedere.",
		seen: "Ho visto",
		held: "Sei rientrato con la mail: quello che era in cassaforte resta chiuso fino al {date}. Accedi con un modo che avevi già per riaprirlo.",
		codes: "I codici di recupero ti fanno rientrare se perdi la passkey.",
		spent: "Hai usato tutti i codici di recupero. Creane di nuovi.",
		make: "Crea",
		later: "Più tardi",
	},
	en: {
		asked: "Somebody asked to get back into your account by mail. The link leaves on {date}.",
		notMe: "Not me",
		sure: "Stop the request?",
		who: "Asked on {date} from {address}",
		block: "Whoever asked cannot ask again for 24 hours. If it was you, let it be.",
		keep: "Let it be",
		confirm: "Stop it",
		stopped: "Request stopped.",
		codeUsed: "A recovery code was used on {date}. If it was not you, check your devices and ways to sign in.",
		seen: "I have seen it",
		held: "You got back in by mail: what was in your vault stays closed until {date}. Sign in with a way you already had to open it.",
		codes: "Recovery codes get you back in if you lose your passkey.",
		spent: "You have used all your recovery codes. Make new ones.",
		make: "Make them",
		later: "Later",
	},
});

/** How long "later" puts the codes aside. */
const LATER_MS = 7 * 24 * 60 * 60 * 1000;

/** Kept per account on this device: when the codes were put aside, and which use of a code was seen. */
const kept = (key: string, account: Account) => Number(localStorage.getItem(`vera.${key}.${account.id}`) ?? 0);
const keep = (key: string, account: Account, value: number) =>
	localStorage.setItem(`vera.${key}.${account.id}`, String(value));

/** Above every page: what can still be stopped, and what has happened. */
export function Warnings({ me, onChanged }: { me: Account; onChanged(): void }) {
	const say = useWords(all);
	const said = useWords(failures);
	const format = useFormats();
	const [stopping, setStopping] = useState(false);
	const [failed, setFailed] = useState<string>();
	const [asking, setAsking] = useState(false);
	const [seen, setSeen] = useState(() => kept("code-used", me));
	const on = (at: number, text: string) => text.replace("{date}", format.dateTime(at));

	const stop = () => {
		setStopping(true);
		setFailed(undefined);
		setAsking(false);
		stopWayBack()
			.then(
				() => announce(say.stopped),
				// Gone already, from the mail or another device: reading again says so.
				(error) => setFailed(error === "unknown" ? undefined : said[failureOf(error)]),
			)
			.finally(() => {
				setStopping(false);
				onChanged();
			});
	};

	return (
		<>
			{me.asked_back && (
				<Notice tone="danger" action={{ label: say.notMe, onAct: () => setAsking(true), busy: stopping }}>
					{failed ? `${failed} ` : ""}
					{on(me.asked_back.ready_at, say.asked)}
				</Notice>
			)}
			{/* A section of its own: the title of the dialog is a header, which in the one of the app would be a second. */}
			<section>
				<Dialog open={asking && !!me.asked_back} onClose={() => setAsking(false)} title={say.sure}>
					{me.asked_back && (
						<p>
							{on(me.asked_back.asked_at, say.who).replace("{address}", me.asked_back.address)}
							{me.asked_back.browser ? ` (${me.asked_back.browser})` : ""}
						</p>
					)}
					<p>{say.block}</p>
					<div className={look.choice}>
						<Button kind="quiet" data-autofocus onClick={() => setAsking(false)}>
							{say.keep}
						</Button>
						<Button kind="main" onClick={stop}>
							{say.confirm}
						</Button>
					</div>
				</Dialog>
			</section>
			{me.code_used_at !== null && me.code_used_at > seen && (
				<Notice
					tone="warning"
					action={{
						label: say.seen,
						icon: "close",
						onAct: () => {
							keep("code-used", me, me.code_used_at ?? 0);
							setSeen(me.code_used_at ?? 0);
						},
					}}
				>
					{on(me.code_used_at, say.codeUsed)}
				</Notice>
			)}
			{me.held_until !== null && <Notice tone="warning">{on(me.held_until, say.held)}</Notice>}
		</>
	);
}

/** Beside the place where a conversation starts, and never in its way. */
export function CodesReminder({ me }: { me: Account }) {
	const say = useWords(all);
	const said = useWords(failures);
	const shown = useShown();
	const [put, setPut] = useState(() => kept("codes-later", me));
	const [opening, setOpening] = useState(false);
	const [failed, setFailed] = useState<string>();
	// A closed vault takes no new codes, and without an account there is no passkey to lose.
	if (accountless(me) || me.codes_left || me.held_until !== null || Date.now() - put < LATER_MS) return null;
	return (
		<div className={look.codes}>
			<p>{failed ?? (me.codes_left === 0 ? say.spent : say.codes)}</p>
			<Button
				busy={opening}
				onClick={() => {
					setOpening(true);
					setFailed(undefined);
					openWays(shown())
						.catch((error) => setFailed(said[failureOf(error)]))
						.finally(() => setOpening(false));
				}}
			>
				{say.make}
			</Button>
			<IconButton
				icon="close"
				label={say.later}
				onClick={() => {
					keep("codes-later", me, Date.now());
					setPut(Date.now());
				}}
			/>
		</div>
	);
}
