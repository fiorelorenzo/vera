import {
	type Agent,
	type Computer,
	type Connection,
	type ConversationId,
	dismiss,
	dragFile,
	fileContent,
	type Limits,
	type Listed,
	type Message,
	openFile,
	openLink,
	queue,
	type Returned,
	retry,
	type SpaceId,
	saveFile,
	say as send,
	sendNow,
	setFolder,
	setMode,
	showFile,
	stopPaying,
	stop as stopWork,
	takeBack,
	type Work,
	type WorkState,
	watchConversation,
	watchWork,
} from "@vera/client";
import {
	asking,
	Behind,
	ComputerLines,
	Decided,
	FACES,
	type Files,
	FilesContext,
	LiveContext,
	type Marked,
	ModeMenu,
	marksOf,
	NowLine,
	onWay,
	Refused,
	type Status,
	StatusContext,
	standingOf,
	Thread,
} from "@vera/conversation";
import {
	announce,
	Button,
	EmptyState,
	Greeting,
	IconButton,
	Notice,
	Skeleton,
	useLong,
	useWaiting,
	useWords,
	Waiting,
	words,
} from "@vera/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Changes } from "./Changes";
import { Composer } from "./Composer";
import type { Drafts } from "./drafts";
import { Failed } from "./Failed";
import { FolderButton, FolderChip, type Folders, useNewFolder } from "./Folder";
import { folderChoices, same } from "./folders";
import { NO_STATE, useLive } from "./live";
import look from "./Talk.module.css";

const all = words({
	it: {
		agent: "Agente",
		messages: "Conversazione",
		write: "Scrivi un messaggio",
		writeWorking: "Scrivi per correggere il lavoro",
		writeLater: "Scrivi per dopo",
		writeWaiting: "Scrivi: parte quando il lavoro riparte",
		catching: "Sto recuperando i messaggi",
		reading: "Apro la conversazione…",
		retry: "Riprova",
		later: "Il resto arriva quando torna la connessione.",
		empty: "Ancora nessun messaggio.",
		hello: (name: string) =>
			`Ciao, sono ${name}. Posso scrivere documenti e leggere le cartelle che scegli. Quello che scrivo lo trovi nella cartella Vera del computer.`,
		mail: "Scrivi una mail",
		mailAsk:
			"Aiutami a scrivere una mail per chiedere un preventivo. Chiedimi quello che ti serve e salvala in un documento.",
		list: "Fai la lista della settimana",
		listAsk: "Aiutami a fare la lista delle cose da fare questa settimana e salvala in un documento.",
		unreadable: "Questa conversazione non si può leggere dalla copia sul dispositivo. Chiudi Vera e riaprila.",
		goneTitle: "Conversazione non disponibile",
		gone: "Non esiste più, oppure non hai più accesso.",
		asks: "L'agente aspetta una tua risposta.",
		go: "Vai",
		notOpened: "Il sistema non ha aperto l'indirizzo.",
		close: "Chiudi avviso",
		after: "Quando finisce",
		stop: "Ferma il lavoro",
		changes: "Modifiche",
		dontRestart: "Non ripartire",
		paying: "Qui continua a consumo, quando il piano è finito.",
		stopPaying: "Smetti",
		stopLeaving: "Richiesta di fermare in invio",
		stopOffline: "Il lavoro si ferma quando torna la connessione. Per ora continua.",
		missed: "Il lavoro era già finito: non c'era niente da fermare.",
		read: "Il messaggio era già partito: è ancora nella conversazione. La copia è nel campo.",
		notDone: "La richiesta non è stata salvata sul dispositivo. Riprova.",
		refused_decide: "La risposta non è stata accettata.",
		refused_answer: "La risposta non è stata accettata.",
		refused_answer_offer: "La risposta non è stata accettata.",
		refused_work_in: "La risposta non è stata accettata.",
		refused_dismiss: "La domanda non si è potuta chiudere.",
		refused_stop: "Il lavoro non si è potuto fermare.",
		refused_send_now: "Il messaggio non si è potuto inviare subito.",
		refused_take_back: "Il messaggio non si è potuto ritirare.",
		refused_stop_running: "Non è stato possibile fermarlo.",
		refused_other: "La richiesta non è stata accettata.",
		refused_set_folder: "La cartella non è stata cambiata.",
		not_allowed: "Non hai il permesso.",
		outdated: "Aggiorna Vera.",
		too_long: "Il testo è troppo lungo.",
		no_room: "Lo spazio per i file è finito.",
		later_why: "Il server è occupato.",
		unknown: "Non esiste più.",
		answered: "Aveva già una risposta.",
		held: "Questo dispositivo è nuovo: serve prima un sì da un tuo dispositivo.",
	},
	en: {
		agent: "Agent",
		messages: "Conversation",
		write: "Write a message",
		writeWorking: "Write to correct the work",
		writeLater: "Write for later",
		writeWaiting: "Write: it goes when the work restarts",
		catching: "Fetching the messages",
		reading: "Opening the conversation…",
		retry: "Retry",
		later: "The rest arrives when the connection is back.",
		empty: "No messages yet.",
		hello: (name: string) =>
			`Hello, I am ${name}. I can write documents and read the folders you choose. What I write is in the Vera folder on your computer.`,
		mail: "Write an email",
		mailAsk: "Help me write an email asking for a quote. Ask me what you need and save it in a document.",
		list: "Make this week's list",
		listAsk: "Help me list what I have to do this week and save it in a document.",
		unreadable: "This conversation cannot be read from the copy on the device. Close Vera and open it again.",
		goneTitle: "Conversation not available",
		gone: "It no longer exists, or you no longer have access.",
		asks: "The agent is waiting for your answer.",
		go: "Go",
		notOpened: "The system did not open the address.",
		close: "Close the notice",
		after: "When it finishes",
		stop: "Stop the work",
		changes: "Changes",
		dontRestart: "Do not restart",
		paying: "This goes on paid by use when the plan is used up.",
		stopPaying: "Stop that",
		stopLeaving: "Sending the request to stop",
		stopOffline: "The work stops when the connection is back. For now it goes on.",
		missed: "The work had already finished: there was nothing to stop.",
		read: "The message had already left: it is still in the conversation. The copy is in the field.",
		notDone: "The request was not saved on the device. Try again.",
		refused_decide: "The answer was not accepted.",
		refused_answer: "The answer was not accepted.",
		refused_answer_offer: "The answer was not accepted.",
		refused_work_in: "The answer was not accepted.",
		refused_dismiss: "The question could not be closed.",
		refused_stop: "The work could not be stopped.",
		refused_send_now: "The message could not be sent at once.",
		refused_take_back: "The message could not be taken back.",
		refused_stop_running: "It could not be stopped.",
		refused_other: "The request was not accepted.",
		refused_set_folder: "The folder was not changed.",
		not_allowed: "You are not allowed to.",
		outdated: "Update Vera.",
		too_long: "The text is too long.",
		no_room: "There is no space left for files.",
		later_why: "The server is busy.",
		unknown: "It no longer exists.",
		answered: "It already had an answer.",
		held: "This device is new: it needs a yes from a device of yours first.",
	},
});

/** Ctrl and the full stop, or Command on a Mac, as the systems stop what runs. */
const STOP_KEYS = "Control+. Meta+.";

/** One conversation: what was said, and the field. */
export function Talk({
	id,
	listed,
	agent,
	computers,
	folders,
	gone,
	returned,
	drafts,
	limits,
	connection,
	focus,
	onRewriteAsNew,
	onModels,
	reviewing,
	onReview,
	onReviewed,
}: {
	id: ConversationId;
	listed: Listed | undefined;
	/** The one that works in it, when one does and it is still there. */
	agent: Agent | undefined;
	computers: readonly Computer[];
	/** The folders its author can have the work done in. */
	folders: Folders;
	/** It was here and is no more. */
	gone: boolean;
	returned: readonly Returned[];
	drafts: Drafts;
	limits: Limits;
	connection: Connection;
	focus: boolean;
	/** For what cannot be written here any more. */
	onRewriteAsNew(returned: Returned): void;
	/** To the person's model accounts, and with a team to their yes for it. */
	onModels(team?: SpaceId): void;
	/** What the job changed is on show. */
	reviewing: boolean;
	onReview(): void;
	onReviewed(): void;
}) {
	const say = useWords(all);
	const [messages, setMessages] = useState<readonly Message[]>();
	const [unreadable, setUnreadable] = useState(false);
	const [sent, setSent] = useState(0);
	const [notOpened, setNotOpened] = useState(false);
	const [decided, setDecided] = useState(false);

	/** How many times the person asked for it again, when it was long in coming. */
	const [tries, setTries] = useState(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: another try watches again
	useEffect(() => watchConversation(id, setMessages, () => setUnreadable(true)), [id, tries]);

	const [{ work, state }, setWork] = useState<{ work: readonly Work[]; state: WorkState }>({
		work: [],
		state: NO_STATE,
	});
	// What cannot be watched is no news beside a conversation that says it cannot be read.
	useEffect(
		() =>
			watchWork(
				id,
				(work, state) => setWork({ work, state }),
				() => {},
			),
		[id],
	);
	// A colleague's card waits for who gave the work: nothing tells this person to come and answer it.
	const yours = listed?.yours !== false;
	// Where its agent works, which its author changes: a folder of the computer it is on, once it is on one.
	const on = listed?.computer?.id;
	const choices =
		yours && listed?.agent ? folderChoices(computers, folders.here.local, folders.jobs, listed.agent, on) : [];
	const folder = listed?.folder ?? undefined;
	const waitsFor = asking(work)?.request;
	useEffect(() => {
		if (waitsFor && yours) announce(say.asks);
	}, [waitsFor, yours, say]);
	// The way to a card is offered while one that waits is not on the screen, and goes to the first such.
	const [away, setAway] = useState<string>();
	// By the cards that are open and not by every change of the work, which with busy helpers never rests.
	const open = work.flatMap((one) => (one.did === "request" && !one.closed ? [one.request] : [])).join("\n");
	const said = messages?.length;
	// Also when messages come: a card may be drawn anew after them.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `said` is what moves the cards
	useEffect(() => {
		if (!open) return setAway(undefined);
		const seen = new Map<Element, boolean>();
		let watch: IntersectionObserver | undefined;
		// A card is drawn a picture after the work that has it.
		const frame = requestAnimationFrame(() => {
			const drawn = [...document.querySelectorAll<HTMLElement>("[data-waiting]")];
			const missing = open.split("\n").find((id) => !drawn.some((card) => card.dataset.request === id));
			if (missing) return setAway(missing);
			watch = new IntersectionObserver((entries) => {
				for (const entry of entries) seen.set(entry.target, entry.isIntersecting);
				setAway(drawn.find((card) => seen.get(card) === false)?.dataset.request);
			});
			for (const card of drawn) watch.observe(card);
		});
		return () => {
			cancelAnimationFrame(frame);
			watch?.disconnect();
		};
	}, [open, said]);
	// Not for the moment the conversation takes to follow its end.
	const farAway = useLong(!!away, 400);

	const going = useMemo(() => onWay(state), [state]);
	const offline = connection !== "online";
	// Without a line the server says nothing of now: what it said last stays, so that words meant to wait still wait.
	const known = useRef<boolean>(undefined);
	if (state.now) known.current = state.now.working;
	else if (!offline) known.current = undefined;
	const working = known.current === true;

	// A stop is over when the work says it stopped. One that finds the work over says so: nothing else would.
	const [stopAsked, setStopAsked] = useState<number>();
	const [missed, setMissed] = useState(false);
	useEffect(() => {
		if (stopAsked === undefined || going.stop) return;
		const since = work.filter((one) => one.n > stopAsked);
		if (since.some((one) => one.did === "stop")) setStopAsked(undefined);
		// A turn that has ended since is what was to be stopped: the next press is about what runs after it.
		else if (since.some((one) => one.did === "turn")) {
			setStopAsked(undefined);
			if (!working && since.some((one) => one.did === "turn" && one.ending !== "stopped")) {
				setMissed(true);
				announce(say.missed);
			}
		}
	}, [stopAsked, going.stop, work, working, say]);
	useEffect(() => {
		if (working) setMissed(false);
	}, [working]);

	useEffect(() => {
		for (const { send } of state.refused) {
			// A stop that was refused is not waited for any more.
			if (send.do === "stop") setStopAsked(undefined);
			// What was not taken back can be asked again.
			if (send.do === "take_back") drafts.release({ kind: "message", conversation: id, message: send.message });
		}
	}, [state.refused, drafts, id]);

	const [notDone, setNotDone] = useState(false);
	const act = (doing: Promise<unknown>) => {
		setNotDone(false);
		doing.catch(() => {
			setNotDone(true);
			announce(say.notDone);
		});
	};
	// One that waits for its plan starts again by itself unless it is stopped.
	const waiting = listed?.resumes_at != null;
	const stoppable = !gone && !!agent && yours && (working || !!waitsFor || waiting);
	const stop = () => {
		// One is enough: each one asked is written down.
		if (going.stop || stopAsked !== undefined) return;
		setStopAsked(work.at(-1)?.n ?? 0);
		const asked = stopWork(id);
		// One that could not be written down can be pressed again.
		asked.catch(() => setStopAsked(undefined));
		act(asked);
	};
	const stopNow = useRef(stop);
	stopNow.current = stop;
	useEffect(() => {
		if (!stoppable) return;
		const key = (event: KeyboardEvent) => {
			if (event.key !== "." || !(event.ctrlKey || event.metaKey) || event.defaultPrevented) return;
			event.preventDefault();
			if (!event.repeat) stopNow.current();
		};
		addEventListener("keydown", key);
		return () => removeEventListener("keydown", key);
	}, [stoppable]);

	const behind = !gone && !!listed && !listed.waiting && (listed.behind || (messages?.length === 0 && listed.last > 0));
	// Said only when it lasts: a moment of catching up is not news.
	const catching = useLong(behind, 600);
	const fetching = connection === "online" ? say.catching : say.later;
	useEffect(() => {
		if (catching) announce(fetching);
	}, [catching, fetching]);

	/** Messages taken back, to say so if one turns out to have been read. */
	const [tookBack, setTookBack] = useState<ReadonlySet<string>>(new Set());
	// Nothing written is thrown away by one press: it goes back to the field. What cannot be saved there stays where it
	// is, and the field says so. Words for an agent may have left already, so the server is asked to take them back.
	const letGo = (message: Message) => {
		const asked = { kind: "message", conversation: id, message: message.id } as const;
		const doing = listed?.agent ? () => takeBack(id, message.id) : undefined;
		setTookBack((was) => new Set(was).add(message.id));
		const came = { conversation: id, files: message.files };
		drafts.reclaim(id, message.text, asked, doing, came).catch(() => {});
	};
	const marks = useMemo(() => marksOf(state), [state]);
	const lateToTake = !!messages?.some(
		(message) => tookBack.has(message.id) && message.state !== "waiting" && !marks.has(message.id),
	);
	const marked: Marked = useMemo(
		() => ({
			marks,
			leaving: going.messages,
			onSendNow: (message) => handlers.current.sendNow(message),
			onTakeBack: (message) => handlers.current.letGo(message),
		}),
		[marks, going.messages],
	);
	// The same functions for the life of the conversation, so that no message is drawn again because of them.
	const handlers = useRef({ letGo, sendNow: (message: Message) => act(sendNow(id, message.id)) });
	handlers.current = { letGo, sendNow: (message) => act(sendNow(id, message.id)) };

	const judged = work.some((one) => one.did === "judged");
	const changed = work.some((one) => one.did === "changed");
	const openAddress = useCallback(
		(address: string) => {
			setNotOpened(false);
			openLink(address).catch(() => {
				setNotOpened(true);
				announce(say.notOpened);
			});
		},
		[say],
	);
	const newFolder = useNewFolder(folders);
	const live = useLive(id, {
		name: agent?.name ?? say.agent,
		look: agent?.look,
		work,
		state,
		offline,
		yours,
		openModels: onModels,
		openChanges: onReview,
		openLink: openAddress,
		resumesAt: listed?.resumes_at ?? null,
		newFolder,
	});
	const standing = standingOf(work, state, working);
	// Where the changes took the place of the conversation, as on a phone, what the agent asks is behind them: they
	// give way to it.
	const conversationBox = useRef<HTMLDivElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a request that arrives closes them, not their opening
	useEffect(() => {
		if (waitsFor && reviewing && conversationBox.current?.offsetParent === null) onReviewed();
	}, [waitsFor]);
	const waitingSteps = work
		.flatMap((one) => (one.did === "request" && !one.closed && one.ask.kind === "permission" ? [one.ask.step] : []))
		.join("\n");
	// Nothing is claimed of a step before the server has said whether anything runs.
	const running =
		known.current === undefined
			? undefined
			: standing === "working" || (standing === "asks" && state.now?.computer?.on !== false);
	const status: Status = useMemo(
		() => ({ waiting: new Set(waitingSteps.split("\n")), running }),
		[waitingSteps, running],
	);
	const [later, setLater] = useState<"now" | "after">("now");
	// With nothing at work, what is written waits with the job: there is nothing to correct and nothing to queue after.
	const steering = stoppable && !waiting;
	const queued = steering && later === "after";
	const rewrite = (back: Returned) => {
		if (gone) onRewriteAsNew(back);
		else {
			const came = { conversation: id, files: back.files };
			drafts.reclaim(id, back.text, back.asked, undefined, came).catch(() => {});
		}
	};
	// Nothing to show yet, with more to come when there is a line.
	const opening = useWaiting(
		!gone && !unreadable && (messages === undefined || (behind && messages.length === 0 && !offline)),
	);
	// The messages of a gone conversation come back with it, and are shown as refused.
	const shown = gone || opening ? [] : (messages ?? []);
	const after = (
		<>
			{catching && !opening && <Waiting {...(offline ? { long: false as const } : {})}>{fetching}</Waiting>}
			{/* While it waits for the person the card says so, not what it was doing. */}
			{!gone && agent && standing === "working" && <NowLine agent={agent} state={FACES[standing]} now={state.now} />}
			{/* Not while something written here is still to leave: it may already be asking. */}
			{!gone && yours && listed?.stands === "failed" && !listed.unsent && !returned.length && (
				<Failed
					key={work.findLast((one) => one.did === "turn")?.n}
					conversation={id}
					agent={agent}
					work={work}
					onRetry={(text) => retry(id, text).then(() => setSent((n) => n + 1))}
				/>
			)}
			{returned.map((back) => (
				<Refused
					key={back.asked.kind === "message" ? back.asked.message : back.conversation}
					of={back.asked.kind === "message" ? "message" : "conversation"}
					text={back.text}
					files={back.files}
					refused={back.refused_file}
					why={back.why}
					onRewrite={() => rewrite(back)}
					onRemove={() => dismiss(back.asked)}
				/>
			))}
		</>
	);
	// A press sends the words, and one is enough. What is written in the field stays.
	const tried = useRef(false);
	const attempt = (text: string) => () => {
		if (tried.current) return;
		tried.current = true;
		const sending = retry(id, text).then(() => setSent((n) => n + 1));
		sending.catch(() => {
			tried.current = false;
		});
		act(sending);
	};
	// A try whose words are in the conversation, or came back, has done its part: taken away again, it can be pressed.
	useEffect(() => {
		if (messages?.length || returned.length) tried.current = false;
	}, [messages?.length, returned.length]);
	const empty =
		listed?.chat && yours && agent ? (
			<Greeting
				look={agent.look}
				text={say.hello(agent.name)}
				tries={[
					{ label: say.mail, onTry: attempt(say.mailAsk) },
					{ label: say.list, onTry: attempt(say.listAsk) },
				]}
			/>
		) : (
			<p className={look.quiet}>{say.empty}</p>
		);
	const foot = (
		<>
			{!gone &&
				state.refused.map(({ send, why }) => {
					if (!("action" in send)) return null;
					const what = `refused_${send.do}`;
					const reason = why === "later" ? say.later_why : say[why];
					return (
						<Notice
							key={send.action}
							tone="danger"
							action={{
								label: say.close,
								icon: "close",
								onAct: () => act(dismiss({ kind: "action", conversation: id, action: send.action })),
							}}
						>
							{`${Object.hasOwn(say, what) ? say[what as "refused_stop"] : say.refused_other} ${reason}`}
						</Notice>
					);
				})}
			{!gone && agent && <ComputerLines agent={agent.name} computers={computers} now={state.now} />}
			{notDone && <Notice tone="warning">{say.notDone}</Notice>}
			{missed && <p className={look.quiet}>{say.missed}</p>}
			{lateToTake && (
				<Notice tone="warning" action={{ label: say.close, icon: "close", onAct: () => setTookBack(new Set()) }}>
					{say.read}
				</Notice>
			)}
			{going.stop && (
				<Waiting {...(offline ? { long: false as const } : {})}>{offline ? say.stopOffline : say.stopLeaving}</Waiting>
			)}
			{!gone && yours && waitsFor && farAway && (
				<div className={look.asks}>
					<span>{say.asks}</span>
					<Button
						onClick={() => {
							const card = document.querySelector<HTMLElement>(`[data-request="${away}"]`);
							card?.scrollIntoView({ block: "start" });
							// The card and no button of it: a key still down would press one.
							card?.focus({ preventScroll: true });
						}}
					>
						{say.go}
					</Button>
				</div>
			)}
			{!gone && <Behind />}
		</>
	);
	const files = useMemo<Files>(
		() => ({
			content: (file) => fileContent(id, file),
			save: (file) => saveFile(id, file),
			show: (file) => showFile(file.id),
			open: (file) => openFile(id, file),
			// A phone has nowhere to drag to.
			drag: matchMedia("(pointer: fine)").matches ? (file) => dragFile(id, file) : undefined,
		}),
		[id],
	);
	return (
		<FilesContext value={files}>
			<LiveContext value={live}>
				{newFolder.dialogs}
				<StatusContext value={status}>
					<div className={look.sides} data-reviewing={(reviewing && yours && !gone) || undefined}>
						<div className={look.talk} ref={conversationBox}>
							{/* The cards in the conversation have headings of their own, under this one. */}
							<h2 className="unseen">{say.messages}</h2>
							{unreadable ? (
								<EmptyState failed title={say.goneTitle}>
									{say.unreadable}
								</EmptyState>
							) : (
								<Thread
									messages={shown}
									agent={agent?.name ?? say.agent}
									face={agent?.look}
									work={gone || opening ? undefined : work}
									marked={marked}
									sent={sent}
									onCancel={letGo}
									onOpenLink={openAddress}
								>
									{gone && <EmptyState title={say.goneTitle}>{say.gone}</EmptyState>}
									{opening && (
										<Skeleton
											of="messages"
											label={say.reading}
											long={{ action: { label: say.retry, onAct: () => setTries(tries + 1) } }}
										/>
									)}
									{!gone && !opening && messages?.length === 0 && !behind && returned.length === 0 && empty}
									{after}
								</Thread>
							)}
							<div className={look.foot}>
								{notOpened && (
									<Notice tone="warning" action={{ label: say.close, icon: "close", onAct: () => setNotOpened(false) }}>
										{say.notOpened}
									</Notice>
								)}
								{foot}
								{/* The yes given here is seen here, and taken back here. */}
								{!gone && yours && listed?.paying && (
									<p className={look.quiet} data-paying="">
										{say.paying}{" "}
										<Button kind="quiet" onClick={() => act(stopPaying(id))}>
											{say.stopPaying}
										</Button>
									</p>
								)}
								{!gone && folder && (
									<FolderChip
										path={folder.path}
										copy={choices.find((one) => same(folder, one))?.copy}
										onRemove={yours ? () => act(setFolder(id, null)) : undefined}
									/>
								)}
								{!gone && (
									<Composer
										drafts={drafts}
										field={id}
										limits={limits}
										placeholder={
											waiting ? say.writeWaiting : queued ? say.writeLater : stoppable ? say.writeWorking : say.write
										}
										stop={
											stoppable
												? {
														label: waiting ? say.dontRestart : say.stop,
														shortcut: STOP_KEYS,
														onStop: stop,
														busy: going.stop || stopAsked !== undefined,
													}
												: undefined
										}
										before={
											<>
												{yours && listed?.agent && (
													<FolderButton
														folders={folders}
														choices={choices}
														chosen={folder}
														choose={(picked) => act(setFolder(id, { computer: picked.computer, path: picked.path }))}
														on={on}
													/>
												)}
												{listed && (
													<ModeMenu
														mode={listed.mode}
														onMode={yours ? (mode) => act(setMode(id, mode)) : undefined}
														unwalled={!!state.now?.computer?.missing}
														onDecided={judged ? () => setDecided(true) : undefined}
													/>
												)}
												{yours && changed && (
													<IconButton
														icon="changes"
														label={say.changes}
														aria-expanded={reviewing}
														onClick={reviewing ? onReviewed : onReview}
													/>
												)}
												{/* While the agent works, words can wait until it has finished. */}
												{steering && (
													<IconButton
														icon="clock"
														label={say.after}
														aria-pressed={later === "after"}
														onClick={() => setLater(later === "after" ? "now" : "after")}
													/>
												)}
											</>
										}
										focus={focus}
										onSend={async (text) => {
											await (queued ? queue : send)(id, text, id);
											setSent((n) => n + 1);
										}}
									/>
								)}
							</div>
							<Decided open={decided} onClose={() => setDecided(false)} work={work} />
						</div>
						{reviewing && yours && !gone && (
							<Changes
								key={id}
								conversation={id}
								messages={messages ?? []}
								work={work}
								agent={agent?.name ?? say.agent}
								face={live.look}
								computer={state.now?.computer}
								online={connection === "online"}
								onOpenLink={openAddress}
								asks={waitsFor !== undefined}
								onClose={onReviewed}
							/>
						)}
					</div>
				</StatusContext>
			</LiveContext>
		</FilesContext>
	);
}
