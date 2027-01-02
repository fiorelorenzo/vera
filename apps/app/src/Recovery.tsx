/**
 * What the person is told about who gets into their account: that this device is new and what is closed to it, that
 * another one is and waits for their yes, an invitation whose link they opened, a code that was used, and, until they
 * make them, the codes to keep.
 */
import {
	type Account,
	acceptInvitation,
	admitDevice,
	type DeviceSession,
	forgetInvitation,
	joinedSaid,
	type Standing,
	type System,
	signOutDevice,
} from "@vera/client";
import { announce, Button, Dialog, IconButton, Notice, useFormats, useWords, words } from "@vera/ui";
import { useEffect, useState } from "react";
import { accountless } from "./account";
import { CodesDialog } from "./Codes";
import { failureOf, failures } from "./failures";
import { useInvitation } from "./invitation";
import look from "./Recovery.module.css";

const all = words({
	it: {
		closed: "Password e account collegati sono chiusi fino al {date}.",
		confirm: "Per aprirli subito, dì di sì da un tuo dispositivo.",
		newTitle: { desktop: "È il tuo nuovo computer?", phone: "È il tuo nuovo telefono?", program: "Sei tu?" },
		newMore: "{name} è entrato con la tua mail il {date}. Se è tuo, gli apri password e account.",
		system: "Sistema: {system}.",
		sameNetwork: "È entrato dalla stessa rete di questo dispositivo.",
		otherNetwork: "È entrato da una rete diversa da quella di questo dispositivo.",
		see: "Vedi",
		yes: "Sì, è mio",
		no: "No, mandalo via",
		admitted: "Aperto a {name}.",
		thrown: "{name} è scollegato. Metti al sicuro la tua mail.",
		codeUsed: "Il {date} è stato usato un codice di recupero. Se non sei stato tu, controlla i dispositivi.",
		seen: "Ho visto",
		finger: "Il {date} è stata aggiunta un'impronta al tuo account. Se non sei stato tu, toglila in Accesso.",
		codes: "I codici di recupero ti fanno rientrare se perdi la mail.",
		spent: "Hai usato tutti i codici di recupero. Creane di nuovi.",
		make: "Crea",
		later: "Più tardi",
		invitedTitle: "{by} ti invita in {team}",
		invitedMore: "Il team vede i lavori di {team}. Chat e password restano solo tue.",
		join: "Entra",
		notNow: "Non ora",
		joined: "Sei in {team}.",
		close: "Ho visto",
	},
	en: {
		closed: "Passwords and connected accounts are closed until {date}.",
		confirm: "To open them now, say yes from a device of yours.",
		newTitle: { desktop: "Is this your new computer?", phone: "Is this your new phone?", program: "Is this you?" },
		newMore: "{name} got in with your mail on {date}. If it is yours, you open passwords and accounts to it.",
		system: "System: {system}.",
		sameNetwork: "It got in from the same network as this device.",
		otherNetwork: "It got in from a different network than this device.",
		see: "See it",
		yes: "Yes, it is mine",
		no: "No, send it away",
		admitted: "Open to {name}.",
		thrown: "{name} is signed out. Make your mailbox safe.",
		codeUsed: "A recovery code was used on {date}. If it was not you, check your devices.",
		seen: "I have seen it",
		finger: "A fingerprint was added to your account on {date}. If it was not you, remove it under Signing in.",
		codes: "Recovery codes get you back in if you lose your mailbox.",
		spent: "You have used all your recovery codes. Make new ones.",
		make: "Make them",
		later: "Later",
		invitedTitle: "{by} invites you to {team}",
		invitedMore: "The team sees the work of {team}. Chats and passwords stay yours.",
		join: "Join",
		notNow: "Not now",
		joined: "You are in {team}.",
		close: "I have seen it",
	},
});

const SYSTEMS: Record<System, string> = {
	mac: "Mac",
	windows: "Windows",
	linux: "Linux",
	iphone: "iPhone",
	android: "Android",
};

/** How long "later" puts the codes aside. */
const LATER_MS = 7 * 24 * 60 * 60 * 1000;

/** Kept per account on this device: when the codes were put aside, and which use of a code was seen. */
const kept = (key: string, account: Account) => Number(localStorage.getItem(`vera.${key}.${account.id}`) ?? 0);
const keep = (key: string, account: Account, value: number) =>
	localStorage.setItem(`vera.${key}.${account.id}`, String(value));

/** Above every page: what this device may not do yet, who waits for a yes, and what has happened. */
export function Warnings({ me, standing, onChanged }: { me: Account; standing: Standing; onChanged(): void }) {
	const say = useWords(all);
	const format = useFormats();
	const [seen, setSeen] = useState(() => kept("code-used", me));
	const [fingerSeen, setFingerSeen] = useState(() => kept("finger-added", me));
	const on = (at: number, text: string) => text.replace("{date}", format.day(at));

	return (
		<>
			{me.held_until !== null && (
				<Notice tone="warning" icon="lock">
					{on(me.held_until, say.closed)}
					{me.another ? ` ${say.confirm}` : ""}
				</Notice>
			)}
			{standing.joined && (
				<Notice
					tone="warning"
					icon="check"
					action={{ label: say.close, icon: "close", onAct: () => void joinedSaid() }}
				>
					{say.joined.replace("{team}", standing.joined)}
				</Notice>
			)}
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
			{!!me.finger_added_at && me.finger_added_at > fingerSeen && (
				<Notice
					tone="warning"
					action={{
						label: say.seen,
						icon: "close",
						onAct: () => {
							keep("finger-added", me, me.finger_added_at ?? 0);
							setFingerSeen(me.finger_added_at ?? 0);
						},
					}}
				>
					{on(me.finger_added_at, say.finger)}
				</Notice>
			)}
			{/* A section of its own: the title of a dialog is a header, which in the one of the app would be a second. */}
			<section>
				<NewDevice waiting={me.waiting} onChanged={onChanged} />
				{/* A held device takes no invitation: it keeps it, and offers it after the yes. */}
				<Invited shown={standing.invited && me.held_until === null} />
			</section>
		</>
	);
}

/** One device that waits at a time, said in a line. The question opens only when the person asks to see it. */
function NewDevice({ waiting, onChanged }: { waiting: readonly DeviceSession[]; onChanged(): void }) {
	const say = useWords(all);
	const format = useFormats();
	const [asked, setAsked] = useState<string>();
	/** What the last answer did, and what there is to do next. */
	const [outcome, setOutcome] = useState<string>();
	const device = waiting[0];
	const id = device?.id;
	const kind = device?.kind;
	// Once for each device: the account is read again and again.
	useEffect(() => {
		if (id && kind) announce(say.newTitle[kind]);
	}, [id, kind, say]);

	return (
		<>
			{outcome && (
				<Notice
					tone="warning"
					icon="check"
					action={{ label: say.seen, icon: "close", onAct: () => setOutcome(undefined) }}
				>
					{outcome}
				</Notice>
			)}
			{device && (
				<Notice
					tone="warning"
					icon="lock"
					action={{ label: say.see, icon: "chevron", onAct: () => setAsked(device.id) }}
				>
					{say.newMore.replace("{name}", device.name).replace("{date}", format.dateTime(device.made_at))}
				</Notice>
			)}
			<DeviceQuestion
				device={device && asked === device.id ? device : undefined}
				onClose={() => setAsked(undefined)}
				onAnswered={setOutcome}
				onTried={onChanged}
			/>
		</>
	);
}

type Answered = {
	onClose(): void;
	onAnswered?(said: string): void;
	/** After an answer, done or not. */
	onTried(): void;
};

/** The question over the page, from the line that says a device waits. */
function DeviceQuestion({ device, ...answered }: Answered & { device: DeviceSession | undefined }) {
	const say = useWords(all);
	return (
		<Dialog open={!!device} onClose={answered.onClose} title={device ? say.newTitle[device.kind] : ""}>
			{device && <DeviceAsk device={device} {...answered} />}
		</Dialog>
	);
}

/**
 * Whether a new device is the person's, asked the same way wherever it is asked: with what it is and from where. No
 * button of it has the focus: no key typed for something else says yes.
 */
export function DeviceAsk({
	device,
	titled = false,
	onClose,
	onAnswered,
	onTried,
}: Answered & {
	device: DeviceSession;
	/** Where nothing else has said the question. */
	titled?: boolean;
}) {
	const say = useWords(all);
	const said = useWords(failures);
	const format = useFormats();
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<string>();
	/** From where, as far as the server can tell. */
	const from = [
		device.system && say.system.replace("{system}", SYSTEMS[device.system]),
		device.same_network === true && say.sameNetwork,
		device.same_network === false && say.otherNetwork,
	]
		.filter(Boolean)
		.join(" ");

	const answer = async (what: () => Promise<string | undefined>) => {
		setBusy(true);
		setFailed(undefined);
		try {
			const done = await what();
			if (done) {
				announce(done);
				onAnswered?.(done);
				onClose();
			}
		} catch (error) {
			setFailed(said[failureOf(error)]);
		}
		setBusy(false);
		onTried();
	};

	return (
		<>
			{titled && <p className={look.question}>{say.newTitle[device.kind]}</p>}
			<p tabIndex={-1} data-autofocus>
				{say.newMore.replace("{name}", device.name).replace("{date}", format.dateTime(device.made_at))}
			</p>
			{from && <p>{from}</p>}
			{failed && <Notice tone="warning">{failed}</Notice>}
			<div className={look.choice}>
				<Button
					kind="main"
					busy={busy}
					onClick={() =>
						void answer(async () => {
							await admitDevice(device.id);
							return say.admitted.replace("{name}", device.name);
						})
					}
				>
					{say.yes}
				</Button>
				<Button
					kind="quiet"
					className={look.away ?? ""}
					busy={busy}
					onClick={() =>
						void answer(async () =>
							(await signOutDevice(device.id, device.name)) ? say.thrown.replace("{name}", device.name) : undefined,
						)
					}
				>
					{say.no}
				</Button>
			</div>
		</>
	);
}

/** An invitation whose link was opened by somebody who is in already: a line, and the question when asked for. */
function Invited({ shown }: { shown: boolean }) {
	const say = useWords(all);
	const said = useWords(failures);
	const { invite: found } = useInvitation(shown);
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<string>();
	const [open, setOpen] = useState(false);
	const fill = (text: string) => text.replace("{by}", found?.by ?? "").replace("{team}", found?.team ?? "Vera");
	const join = () => {
		setBusy(true);
		setFailed(undefined);
		acceptInvitation()
			.catch((error) => setFailed(said[failureOf(error)]))
			.finally(() => setBusy(false));
	};
	if (!shown || !found) return null;
	return (
		<>
			<Notice tone="warning" icon="person" action={{ label: say.see, onAct: () => setOpen(true) }}>
				{fill(say.invitedTitle)}
			</Notice>
			<Dialog open={open} onClose={() => setOpen(false)} title={fill(say.invitedTitle)}>
				<p tabIndex={-1} data-autofocus>
					{fill(say.invitedMore)}
				</p>
				{failed && <Notice tone="warning">{failed}</Notice>}
				<div className={look.choice}>
					<Button kind="main" busy={busy} onClick={join}>
						{say.join}
					</Button>
					<Button kind="quiet" onClick={() => void forgetInvitation()}>
						{say.notNow}
					</Button>
				</div>
			</Dialog>
		</>
	);
}

/** Beside the place where a conversation starts, and never in its way. */
export function CodesReminder({ me }: { me: Account }) {
	const say = useWords(all);
	const [put, setPut] = useState(() => kept("codes-later", me));
	const [making, setMaking] = useState(false);
	const [made, setMade] = useState(false);
	// Without a mailbox there is no way to lose, and a new device makes none.
	const none = accountless(me) || !me.email || me.held_until !== null;
	if (none || (!making && (made || me.codes_left || Date.now() - put < LATER_MS))) return null;
	return (
		<>
			{!made && (
				<div className={look.codes}>
					<p>{me.codes_left === 0 ? say.spent : say.codes}</p>
					<Button onClick={() => setMaking(true)}>{say.make}</Button>
					<IconButton
						icon="close"
						label={say.later}
						onClick={() => {
							keep("codes-later", me, Date.now());
							setPut(Date.now());
						}}
					/>
				</div>
			)}
			<CodesDialog
				account={me.id}
				open={making}
				email={me.email}
				onClose={() => setMaking(false)}
				onMade={() => setMade(true)}
			/>
		</>
	);
}
