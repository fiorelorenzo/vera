import {
	type Account,
	type Computer,
	type DeviceSession,
	eraseKept,
	type Failure,
	giveUp,
	type Listing,
	devices as readDevices,
	removeComputer,
	type Standing,
	signOut,
	signOutDevice,
	signOutOthers,
	type Unfinished,
	unshareFolder,
	watchTeam,
} from "@vera/client";
import {
	announce,
	Button,
	Confirm,
	Icon,
	IconButton,
	Inline,
	List,
	Notice,
	plural,
	Row,
	Skeleton,
	useFormats,
	useWaiting,
	useWords,
	words,
} from "@vera/ui";
import { useCallback, useEffect, useState } from "react";
import { AccountOffer } from "./account";
import look from "./Devices.module.css";
import { failureOf, failures } from "./failures";
import { named } from "./folders";
import { Join } from "./Join";
import { DeviceAsk } from "./Recovery";
import { ThisComputer, type ThisComputerState } from "./ThisComputer";

const all = words({
	it: {
		list: "Dove hai fatto l'accesso",
		loading: "Carico i dispositivi…",
		retry: "Riprova",
		here: "Questo dispositivo",
		newOne: "Nuovo: password e account chiusi fino al {date}",
		admit: "Sì, è mio",
		admitOne: "Apri password e account a",
		desktop: "Computer",
		phone: "Telefono",
		program: "Programma",
		used: "ultimo uso",
		leave: "Esci",
		leaveOne: "Esci da questo dispositivo",
		out: "Scollega",
		others: "Scollega tutti gli altri",
		outTitle: "Scollegare {name}?",
		outMore: "Per rientrare dovrà accedere di nuovo.",
		othersTitle: "Scollegare tutti gli altri?",
		othersMore: "Resti collegato solo da qui.",
		leaveTitle: "Uscire da questo dispositivo?",
		leaveMore: "La copia delle conversazioni su questo dispositivo viene cancellata. Quelle sul server restano.",
		unsent: plural({
			one: "{n} messaggio non è ancora partito e andrà perso.",
			other: "{n} messaggi non sono ancora partiti e andranno persi.",
		}),
		drafts: plural({ one: "{n} bozza andrà persa.", other: "{n} bozze andranno perse." }),
		keep: "Annulla",
		signingOut: "Scollego",
		notOut: "non è stato scollegato.",
		notOthers: "Gli altri dispositivi non sono stati scollegati.",
		signingOthers: "Scollego gli altri dispositivi…",
		erasing: "Cancello la copia…",
		removing: "Rimuovo",
		notRemoved: "non è stato rimosso.",
		letBe: "Lascia stare",
		letIn: "Collega un computer",
		computerTitle: "Rimuovere anche il computer?",
		computerFrom: "Era stato fatto entrare dal dispositivo scollegato:",
		computerMore: "Se non è tuo o non lo riconosci, rimuovilo: non potrà più lavorare per te.",
		computerKeep: "Tienilo",
		computerRemove: "Rimuovilo",
		computers: "I tuoi computer",
		on: "Raggiungibile",
		off: "Non raggiungibile dal",
		waiting: "Acceso, ma non può ancora lavorare",
		asks: "Manca la protezione: Vera chiederà conferma ogni volta.",
		engine: "Non può ancora far lavorare gli agenti:",
		gone: "non c'è più: gli agenti non la vedono.",
		socket: "non è condivisa: contiene un socket.",
		rules: "non è condivisa: non si può affidare agli agenti.",
		update: "L'aggiornamento non è riuscito, resta la versione di prima:",
		remove: "Rimuovi",
		removeTitle: "Rimuovere {name}?",
		removeMore: "Non lavorerà più per te finché non lo colleghi di nuovo.",
		unshare: "Smetti di condividere",
		unshareTitle: "Non condividere più {name}?",
		unshareMore: "Gli agenti non la vedranno più, e il lavoro che la usa si ferma.",
		unshareLater: "Il computer non è raggiungibile: la toglie appena torna.",
		unshared: "Cartella non più condivisa.",
		kept: "Su questo dispositivo è conservata la copia di un altro account, con messaggi mai partiti.",
		erase: "Cancellala",
		eraseTitle: "Cancellare la copia dell'altro account?",
		cancel: "Chiudi",
		eraseMore: "I messaggi e le bozze mai partiti andranno persi.",
		notErased: "La copia non si è potuta cancellare ora: Vera ci riprova al prossimo avvio.",
		done: "Dispositivo scollegato.",
		doneOthers: "Altri dispositivi scollegati.",
		removed: "Computer rimosso.",
	},
	en: {
		list: "Where you are signed in",
		loading: "Loading devices…",
		retry: "Retry",
		here: "This device",
		newOne: "New: passwords and accounts closed until {date}",
		admit: "Yes, it is mine",
		admitOne: "Open passwords and accounts to",
		desktop: "Computer",
		phone: "Phone",
		program: "Program",
		used: "last used",
		leave: "Sign out",
		leaveOne: "Sign out of this device",
		out: "Sign out",
		others: "Sign out all others",
		outTitle: "Sign out {name}?",
		outMore: "To come back it has to sign in again.",
		othersTitle: "Sign out all others?",
		othersMore: "You stay signed in only here.",
		leaveTitle: "Sign out of this device?",
		leaveMore: "The copy of the conversations on this device is erased. Those on the server stay.",
		unsent: plural({
			one: "{n} message has not left yet and will be lost.",
			other: "{n} messages have not left yet and will be lost.",
		}),
		drafts: plural({ one: "{n} draft will be lost.", other: "{n} drafts will be lost." }),
		keep: "Cancel",
		signingOut: "Signing out",
		notOut: "was not signed out.",
		notOthers: "The other devices were not signed out.",
		signingOthers: "Signing out the other devices…",
		erasing: "Erasing the copy…",
		removing: "Removing",
		notRemoved: "was not removed.",
		letBe: "Let it be",
		letIn: "Connect a computer",
		computerTitle: "Remove the computer too?",
		computerFrom: "It was let in from the device you signed out:",
		computerMore: "If it is not yours or you do not know it, remove it: it will not work for you any more.",
		computerKeep: "Keep it",
		computerRemove: "Remove it",
		computers: "Your computers",
		on: "Reachable",
		off: "Not reachable since",
		waiting: "On, but it cannot work yet",
		asks: "The protection is missing: Vera will ask each time.",
		engine: "It cannot run agents yet:",
		gone: "is not there any more: agents do not see it.",
		socket: "is not shared: it holds a socket.",
		rules: "is not shared: it cannot be given to agents.",
		update: "The update failed and the version before stays:",
		remove: "Remove",
		removeTitle: "Remove {name}?",
		removeMore: "It will not work for you until you connect it again.",
		unshare: "Stop sharing",
		unshareTitle: "Stop sharing {name}?",
		unshareMore: "Agents will not see it any more, and work that uses it stops.",
		unshareLater: "The computer cannot be reached: it drops the folder as soon as it is back.",
		unshared: "Folder no longer shared.",
		kept: "This device keeps the copy of another account, with messages that never left.",
		erase: "Erase it",
		eraseTitle: "Erase the other account's copy?",
		cancel: "Close",
		eraseMore: "The messages and drafts that never left will be lost.",
		notErased: "The copy could not be erased now: Vera tries again at its next start.",
		done: "Device signed out.",
		doneOthers: "Other devices signed out.",
		removed: "Computer removed.",
	},
});

type Pending =
	| { what: "one"; device: DeviceSession }
	| { what: "computer"; computer: Computer }
	| { what: "folder"; computer: Computer; folder: string }
	| { what: "others" }
	| { what: "this" }
	| { what: "kept" };

/** Where the person is signed in, this device first, their computers, and the computers to let in. */
export function Devices({
	list,
	drafts,
	standing,
	computer,
	me,
}: {
	list: Listing;
	drafts: number;
	standing: Standing;
	computer: ThisComputerState;
	me: Account | undefined;
}) {
	const say = useWords(all);
	const said = useWords(failures);
	const format = useFormats();
	const [devices, setDevices] = useState<DeviceSession[]>();
	const [computers, setComputers] = useState<readonly Computer[]>([]);
	/** Why the list could not be read. What was asked and not done is in the standing. */
	const [failed, setFailed] = useState<Failure>();
	const [confirm, setConfirm] = useState<Pending>();
	const [leaving, setLeaving] = useState(false);
	/** The other account's copy could not all go. */
	const [stuck, setStuck] = useState(false);
	/** The other account's copy is being erased. */
	const [erasing, setErasing] = useState(false);
	/** The folder no longer to be shared, as its computer and path, while it is being taken away. */
	const [unsharing, setUnsharing] = useState<string>();
	const reading = useWaiting(!devices && !failed);
	const signedOut = (done: boolean) => done && announce(say.done);
	const removed = (done: boolean) => done && announce(say.removed);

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
	useEffect(
		() =>
			watchTeam(
				(team) => setComputers(team.computers),
				() => {},
			),
		[],
	);

	const act = async () => {
		if (!confirm) return;
		if (confirm.what === "this") {
			setLeaving(true);
			await signOut().catch((error) => {
				setFailed(failureOf(error));
				setLeaving(false);
				setConfirm(undefined);
			});
			return;
		}
		setConfirm(undefined);
		if (confirm.what === "one") signedOut(await signOutDevice(confirm.device.id, confirm.device.name));
		else if (confirm.what === "others") {
			if (await signOutOthers(others.map((device) => device.id))) announce(say.doneOthers);
		} else if (confirm.what === "computer") removed(await removeComputer(confirm.computer.id, confirm.computer.name));
		else if (confirm.what === "folder") {
			setUnsharing(`${confirm.computer.id} ${confirm.folder}`);
			await unshareFolder(confirm.computer.id, confirm.folder).then(
				() => announce(say.unshared),
				(error) => setFailed(failureOf(error)),
			);
			setUnsharing(undefined);
		} else {
			setErasing(true);
			await eraseKept()
				.then(
					(erased) => setStuck(!erased),
					() => setStuck(true),
				)
				.finally(() => setErasing(false));
		}
		load();
	};

	/** The computers to decide about are asked one by one; what runs or failed is each said. */
	const decide = standing.pending.find((p) => p.todo.what === "decide" && !p.running && !p.failed);
	const undone = standing.pending.filter((p) => p.running || p.failed);
	const question = decide?.todo.what === "decide" ? decide.todo : undefined;
	useEffect(() => {
		if (question) announce(`${say.computerTitle} ${question.name}`);
	}, [question, say]);

	const unsent = list.conversations.reduce((n, c) => n + c.unsent, list.returned.length);
	const others = devices?.filter((device) => !device.current) ?? [];
	/** A new device changes nothing of who gets in: what the server refuses it is not offered. */
	const held = me?.held_until ?? null;
	const detail = (device: DeviceSession) =>
		`${device.current ? say.here : say[device.kind]} · ${
			device.current ? say[device.kind] : `${say.used} ${format.dateTime(device.used_at)}`
		}`;
	const [asked, setAsked] = useState<DeviceSession>();
	const [joining, setJoining] = useState(false);
	/** What is wrong with a computer, a sentence each. */
	const wrong = ({ missing, machine }: Computer) => [
		...(missing ? [say.asks] : []),
		// With the work folder gone, which one says it all: the computer's own words for it are not added.
		...(machine?.engine_missing && !machine.folders.some((folder) => folder.work && folder.missing)
			? [`${say.engine} ${machine.engine_missing}`]
			: []),
		...(machine?.folders ?? []).flatMap((folder) => {
			const why = folder.missing ? say.gone : folder.not_shared ? say[folder.not_shared] : undefined;
			return why ? [`${folder.path} ${why}`] : [];
		}),
		...(machine?.update_failed ? [`${say.update} ${machine.update_failed}.`] : []),
	];
	/** The question about what was pressed, drawn in its row. */
	const ask = (pressed: Pending) => (
		<Confirm
			question={
				{
					one: pressed.what === "one" ? say.outTitle.replace("{name}", pressed.device.name) : "",
					others: say.othersTitle,
					this: say.leaveTitle,
					computer: pressed.what === "computer" ? say.removeTitle.replace("{name}", pressed.computer.name) : "",
					folder: pressed.what === "folder" ? say.unshareTitle.replace("{name}", named(pressed.folder)) : "",
					kept: say.eraseTitle,
				}[pressed.what]
			}
			yes={
				{ one: say.out, others: say.out, this: say.leave, computer: say.remove, folder: say.unshare, kept: say.erase }[
					pressed.what
				]
			}
			no={say.keep}
			busy={leaving}
			onYes={() => void act()}
			onNo={() => setConfirm(undefined)}
		>
			{pressed.what === "folder" && <p className={look.name}>{pressed.folder}</p>}
			{pressed.what === "folder" && !pressed.computer.on && <p>{say.unshareLater}</p>}
			<p>
				{
					{
						one: say.outMore,
						others: say.othersMore,
						this: say.leaveMore,
						computer: say.removeMore,
						folder: say.unshareMore,
						kept: say.eraseMore,
					}[pressed.what]
				}
			</p>
			{pressed.what === "this" && unsent > 0 && <Notice tone="danger">{say.unsent(unsent)}</Notice>}
			{pressed.what === "this" && drafts > 0 && <Notice tone="warning">{say.drafts(drafts)}</Notice>}
		</Confirm>
	);

	return (
		<div className={look.devices}>
			{question && (
				<section key={question.computer} className={look.question} aria-labelledby="decide">
					<h3 id="decide">{say.computerTitle}</h3>
					<p>{say.computerFrom}</p>
					<p className={look.name}>{question.name}</p>
					<p>{say.computerMore}</p>
					<div className={look.choice}>
						<Button onClick={(event) => event.detail < 2 && void giveUp(question)}>{say.computerKeep}</Button>
						<Button
							kind="main"
							onClick={(event) =>
								event.detail < 2 && void removeComputer(question.computer, question.name).then(removed)
							}
						>
							{say.computerRemove}
						</Button>
					</div>
				</section>
			)}
			{undone.map((pending) => (
				<Undone key={key(pending)} pending={pending} then={load} />
			))}
			{failed && (
				<Notice tone="warning" action={{ label: say.retry, icon: "renew", onAct: load }}>
					{said[failed]}
				</Notice>
			)}
			{reading && <Skeleton of="rows" label={say.loading} long={{ action: { label: say.retry, onAct: load } }} />}
			{!reading && devices && (
				<div className={look.rows}>
					<List label={say.list}>
						{devices.map((device) => (
							<Row
								key={device.id}
								leading={
									<span className={look.kind}>
										<Icon name={({ desktop: "laptop", phone: "phone", program: "gear" } as const)[device.kind]} />
									</span>
								}
								title={device.name}
								detail={detail(device)}
								trailing={
									(device.current || held === null) && (
										<>
											{device.held_until !== null && held === null && (
												<Button aria-label={`${say.admitOne} ${device.name}`} onClick={() => setAsked(device)}>
													{say.admit}
												</Button>
											)}
											<Button
												kind="quiet"
												aria-label={device.current ? say.leaveOne : `${say.out} ${device.name}`}
												onClick={() => setConfirm(device.current ? { what: "this" } : { what: "one", device })}
											>
												{device.current ? say.leave : say.out}
											</Button>
										</>
									)
								}
								below={
									device.current && confirm?.what === "this" ? (
										ask(confirm)
									) : confirm?.what === "one" && confirm.device.id === device.id ? (
										ask(confirm)
									) : asked?.id === device.id ? (
										<Inline label={`${say.admitOne} ${device.name}`} onLeave={() => setAsked(undefined)}>
											<DeviceAsk titled device={asked} onClose={() => setAsked(undefined)} onTried={load} />
											<Button kind="quiet" onClick={() => setAsked(undefined)}>
												{say.cancel}
											</Button>
										</Inline>
									) : undefined
								}
							>
								{device.held_until !== null && (
									<span className={look.wrong}>{say.newOne.replace("{date}", format.day(device.held_until))}</span>
								)}
							</Row>
						))}
					</List>
				</div>
			)}
			{/* Without the list, this device can still be left: offline, or with the server gone. */}
			{!devices && failed && <Button onClick={() => setConfirm({ what: "this" })}>{say.leaveOne}</Button>}
			{!devices && confirm?.what === "this" && ask(confirm)}
			{others.length > 1 && held === null && (
				<Button kind="quiet" onClick={() => setConfirm({ what: "others" })}>
					{say.others}
				</Button>
			)}
			{confirm?.what === "others" && ask(confirm)}
			{computers.length > 0 && (
				<section className={look.computers} aria-labelledby="computers">
					<h3 id="computers">{say.computers}</h3>
					<div className={look.rows}>
						<List label={say.computers}>
							{computers.map((computer) => (
								<Row
									key={computer.id}
									leading={
										<span className={look.kind}>
											<Icon name="laptop" />
										</span>
									}
									title={computer.name}
									waiting={!computer.on && computer.waiting}
									detail={
										computer.on
											? say.on
											: computer.waiting
												? say.waiting
												: `${say.off} ${format.dateTime(computer.since)}`
									}
									trailing={
										held === null && (
											<Button
												kind="quiet"
												aria-label={`${say.remove} ${computer.name}`}
												onClick={() => setConfirm({ what: "computer", computer })}
											>
												{say.remove}
											</Button>
										)
									}
									below={
										(confirm?.what === "computer" || confirm?.what === "folder") && confirm.computer.id === computer.id
											? ask(confirm)
											: undefined
									}
								>
									{wrong(computer).map((sentence) => (
										<span key={sentence} className={look.wrong}>
											{sentence}
										</span>
									))}
									{/* What is shared beyond its own work folder: each can be taken back. */}
									{computer.machine?.folders
										.filter((folder) => !folder.usual)
										.map(({ path }) => (
											<span key={path} className={look.folder}>
												<Icon name="folder" />
												<span title={path}>{named(path)}</span>
												<IconButton
													icon="close"
													label={`${say.unshare} ${path}`}
													busy={unsharing === `${computer.id} ${path}`}
													onClick={() => setConfirm({ what: "folder", computer, folder: path })}
												/>
											</span>
										))}
								</Row>
							))}
						</List>
					</div>
				</section>
			)}
			{(computer.here === "not_connected" || (computer.now && computer.now.is !== "done")) && (
				<ThisComputer computer={computer} level={3} />
			)}
			{held === null &&
				(joining ? (
					<Inline label={say.letIn} onLeave={() => setJoining(false)}>
						<Join />
						<Button kind="quiet" onClick={() => setJoining(false)}>
							{say.cancel}
						</Button>
					</Inline>
				) : (
					<Button className={look.wide ?? ""} data-setting="computers" onClick={() => setJoining(true)}>
						{say.letIn}
					</Button>
				))}
			<AccountOffer me={me} moment="devices" />
			{stuck && <Notice tone="warning">{say.notErased}</Notice>}
			{standing.kept > 0 && (
				<Notice
					tone="warning"
					waiting={erasing}
					action={{ label: say.erase, busy: erasing, onAct: () => setConfirm({ what: "kept" }) }}
				>
					{erasing ? say.erasing : say.kept}
				</Notice>
			)}
			{confirm?.what === "kept" && ask(confirm)}
		</div>
	);
}

const key = ({ todo }: Unfinished) =>
	todo.what === "sign_out" ? todo.device : todo.what === "sign_out_others" ? todo.what : todo.computer;

/** One thing asked and not done: being asked, or failed, with why and what to do. */
function Undone({ pending, then }: { pending: Unfinished; then(): void }) {
	const say = useWords(all);
	const said = useWords(failures);
	const { todo, failed } = pending;
	const [trying, setTrying] = useState(false);
	const what = failed
		? todo.what === "sign_out"
			? `${todo.name} ${say.notOut}`
			: todo.what === "sign_out_others"
				? say.notOthers
				: `${todo.name} ${say.notRemoved}`
		: todo.what === "sign_out"
			? `${say.signingOut} ${todo.name}…`
			: todo.what === "sign_out_others"
				? say.signingOthers
				: `${say.removing} ${todo.name}…`;
	const text = failed ? `${what} ${said[failed]}` : what;
	useEffect(() => announce(text), [text]);
	const again = async () => {
		setTrying(true);
		try {
			const [done, said] =
				todo.what === "sign_out"
					? [await signOutDevice(todo.device, todo.name), say.done]
					: todo.what === "sign_out_others"
						? [await signOutOthers(todo.devices), say.doneOthers]
						: [await removeComputer(todo.computer, todo.name), say.removed];
			if (done) announce(said);
		} finally {
			setTrying(false);
		}
		then();
	};
	return (
		<div className={look.undone}>
			<Notice tone="warning" waiting={!failed}>
				{text}
			</Notice>
			{failed && (
				<div className={look.choice}>
					<Button onClick={() => void giveUp(todo)}>{say.letBe}</Button>
					<Button kind="main" busy={trying} onClick={again}>
						{say.retry}
					</Button>
				</div>
			)}
		</div>
	);
}
