import {
	type DeviceSession,
	type Failure,
	type LetIn,
	type Listing,
	devices as readDevices,
	removeComputer,
	signOut,
	signOutDevice,
	signOutOthers,
} from "@vera/client";
import { announce, Button, Dialog, List, Notice, plural, Row, useFormats, useWords, words } from "@vera/ui";
import { useCallback, useEffect, useState } from "react";
import look from "./Devices.module.css";
import { failureOf, failures } from "./failures";
import { Join } from "./Join";

const all = words({
	it: {
		list: "Dove hai fatto l'accesso",
		loading: "Carico i dispositivi…",
		retry: "Riprova",
		here: "Questo dispositivo",
		desktop: "Computer",
		phone: "Telefono",
		used: "ultimo uso",
		leave: "Esci",
		leaveOne: "Esci da questo dispositivo",
		out: "Scollega",
		outNamed: "Scollega",
		others: "Scollega tutti gli altri",
		outTitle: "Scollegare questo dispositivo?",
		outMore: "Il suo accesso finisce subito. Potrà rientrare solo accedendo di nuovo.",
		othersTitle: "Scollegare tutti gli altri?",
		othersMore: "Il loro accesso finisce subito. Resti collegato solo da qui.",
		leaveTitle: "Uscire da questo dispositivo?",
		leaveMore: "La copia delle conversazioni su questo dispositivo viene cancellata. Quelle sul server restano.",
		unsent: plural({
			one: "{n} messaggio non è ancora partito e andrà perso.",
			other: "{n} messaggi non sono ancora partiti e andranno persi.",
		}),
		drafts: plural({ one: "{n} bozza andrà persa.", other: "{n} bozze andranno perse." }),
		keep: "Annulla",
		done: "Dispositivo scollegato.",
		computerTitle: "Rimuovere anche il computer?",
		computerFrom: "Era stato fatto entrare dal dispositivo scollegato:",
		computerMore: "Se non è tuo o non lo riconosci, rimuovilo: non potrà più lavorare per te.",
		computerKeep: "Tienilo",
		computerRemove: "Rimuovilo",
		computerRemoved: "Computer rimosso.",
	},
	en: {
		list: "Where you are signed in",
		loading: "Loading devices…",
		retry: "Retry",
		here: "This device",
		desktop: "Computer",
		phone: "Phone",
		used: "last used",
		leave: "Sign out",
		leaveOne: "Sign out of this device",
		out: "Sign out",
		outNamed: "Sign out",
		others: "Sign out all others",
		outTitle: "Sign out this device?",
		outMore: "Its access ends at once. It can come back only by signing in again.",
		othersTitle: "Sign out all others?",
		othersMore: "Their access ends at once. You stay signed in only here.",
		leaveTitle: "Sign out of this device?",
		leaveMore: "The copy of the conversations on this device is erased. Those on the server stay.",
		unsent: plural({
			one: "{n} message has not left yet and will be lost.",
			other: "{n} messages have not left yet and will be lost.",
		}),
		drafts: plural({ one: "{n} draft will be lost.", other: "{n} drafts will be lost." }),
		keep: "Cancel",
		done: "Device signed out.",
		computerTitle: "Remove the computer too?",
		computerFrom: "It was let in from the device you signed out:",
		computerMore: "If it is not yours or you do not know it, remove it: it will not work for you any more.",
		computerKeep: "Keep it",
		computerRemove: "Remove it",
		computerRemoved: "Computer removed.",
	},
});

type Confirm = { what: "one"; device: DeviceSession } | { what: "others" } | { what: "this" };

/** Where the person is signed in, this device first, and the computers to let in. */
export function Devices({ list, drafts }: { list: Listing; drafts: number }) {
	const say = useWords(all);
	const said = useWords(failures);
	const format = useFormats();
	const [devices, setDevices] = useState<DeviceSession[]>();
	const [failed, setFailed] = useState<Failure>();
	const [confirm, setConfirm] = useState<Confirm>();
	const [busy, setBusy] = useState(false);
	/** Computers a signed-out device had let in, still to be asked about, one at a time. */
	const [computers, setComputers] = useState<LetIn[]>([]);

	const load = useCallback(() => {
		readDevices().then(
			(read) => {
				setDevices(read);
				setFailed(undefined);
			},
			(error) => setFailed(failureOf(error)),
		);
	}, []);
	// Again on coming back to the window: another device may have come or gone meanwhile.
	useEffect(() => {
		load();
		addEventListener("focus", load);
		return () => removeEventListener("focus", load);
	}, [load]);

	const done = (gone: LetIn[]) => {
		setComputers(gone);
		announce(say.done);
		load();
	};
	const act = async () => {
		if (!confirm) return;
		setBusy(true);
		setFailed(undefined);
		try {
			if (confirm.what === "this") await signOut();
			else if (confirm.what === "others") done((await signOutOthers()).computers);
			else done((await signOutDevice(confirm.device.id)).computers);
			setConfirm(undefined);
		} catch (error) {
			setConfirm(undefined);
			setFailed(failureOf(error));
			load();
		} finally {
			setBusy(false);
		}
	};

	const [computer] = computers;
	const next = () => setComputers((all) => all.slice(1));
	const remove = async () => {
		if (!computer) return;
		setBusy(true);
		try {
			await removeComputer(computer.id);
			announce(say.computerRemoved);
		} catch (error) {
			setFailed(failureOf(error));
		}
		setBusy(false);
		next();
	};

	const unsent = list.conversations.reduce((n, c) => n + c.unsent, list.returned.length);
	const others = devices?.filter((device) => !device.current) ?? [];
	const detail = (device: DeviceSession) =>
		`${device.current ? say.here : say[device.kind]} · ${
			device.current ? say[device.kind] : `${say.used} ${format.dateTime(device.used_at)}`
		}`;
	const title = confirm?.what === "this" ? say.leaveTitle : confirm?.what === "others" ? say.othersTitle : say.outTitle;

	return (
		<div className={look.devices}>
			{failed && (
				<Notice tone="warning" action={{ label: say.retry, onAct: load }}>
					{said[failed]}
				</Notice>
			)}
			{!devices && !failed && <p className={look.loading}>{say.loading}</p>}
			{devices && (
				<List label={say.list}>
					{devices.map((device) => (
						<Row
							key={device.id}
							title={device.name}
							detail={detail(device)}
							trailing={
								<Button
									aria-label={device.current ? say.leaveOne : `${say.outNamed} ${device.name}`}
									onClick={() => setConfirm(device.current ? { what: "this" } : { what: "one", device })}
								>
									{device.current ? say.leave : say.out}
								</Button>
							}
						/>
					))}
				</List>
			)}
			{/* Without the list, this device can still be left: offline, or with the server gone. */}
			{!devices && failed && <Button onClick={() => setConfirm({ what: "this" })}>{say.leaveOne}</Button>}
			{others.length > 1 && <Button onClick={() => setConfirm({ what: "others" })}>{say.others}</Button>}
			<Join />

			<Dialog open={!!confirm} onClose={() => !busy && setConfirm(undefined)} title={title}>
				{confirm?.what === "one" && <p className={look.name}>{confirm.device.name}</p>}
				<p>{confirm?.what === "this" ? say.leaveMore : confirm?.what === "others" ? say.othersMore : say.outMore}</p>
				{confirm?.what === "this" && unsent > 0 && <Notice tone="danger">{say.unsent(unsent)}</Notice>}
				{confirm?.what === "this" && drafts > 0 && <Notice tone="warning">{say.drafts(drafts)}</Notice>}
				<div className={look.choice}>
					<Button kind="quiet" data-autofocus onClick={() => setConfirm(undefined)} disabled={busy}>
						{say.keep}
					</Button>
					<Button kind="main" busy={busy} onClick={act}>
						{confirm?.what === "this" ? say.leave : say.out}
					</Button>
				</div>
			</Dialog>
			<Dialog open={!!computer && !confirm} onClose={() => !busy && next()} title={say.computerTitle}>
				<p>{say.computerFrom}</p>
				<p className={look.name}>{computer?.name}</p>
				<p>{say.computerMore}</p>
				<div className={look.choice}>
					<Button kind="quiet" data-autofocus onClick={next} disabled={busy}>
						{say.computerKeep}
					</Button>
					<Button kind="main" busy={busy} onClick={remove}>
						{say.computerRemove}
					</Button>
				</div>
			</Dialog>
		</div>
	);
}
