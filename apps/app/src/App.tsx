import {
	type Account,
	type AgentId,
	type Connection,
	type ConversationId,
	drafts as keptDrafts,
	type Limits,
	type Listing,
	seen as markSeen,
	chat as openChat,
	type Returned,
	account as readAccount,
	limits as readLimits,
	type Standing,
	type Team,
	watchConnection,
	watchList,
	watchStanding,
	watchTeam,
} from "@vera/client";
import { Button, Icon, IconButton, Menu, plural, useWords, words } from "@vera/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import look from "./App.module.css";
import { writeAsNew } from "./actions";
import { ConnectionBar } from "./ConnectionBar";
import { Drafts, type Field } from "./drafts";
import { useFirstUse } from "./FirstUse";
import { chatsOf } from "./frame";
import { Jobs, rowId } from "./Jobs";
import { NewAgent } from "./NewAgent";
import { Warnings } from "./Recovery";
import { useRoute } from "./route";
import { Settings } from "./Settings";
import { Start } from "./Start";
import { ANSWER_MS, reason, Stopped, type Why } from "./Stopped";
import { Talk } from "./Talk";
import { useThisComputer } from "./ThisComputer";
import { Today } from "./Today";
import { Top } from "./Top";

const all = words({
	it: {
		back: "Indietro",
		close: "Chiudi",
		job: "Nuovo lavoro",
		agent: "Nuovo agente",
		jobs: "Lavori",
		conversation: "Conversazione",
		you: "Il tuo menu",
		settings: "Impostazioni",
		undone: plural({ one: "{n} cosa da finire", other: "{n} cose da finire" }),
	},
	en: {
		back: "Back",
		close: "Close",
		job: "New job",
		agent: "New agent",
		jobs: "Jobs",
		conversation: "Conversation",
		you: "Your menu",
		settings: "Settings",
		undone: plural({ one: "{n} thing to finish", other: "{n} things to finish" }),
	},
});

/** How often the account is read again while the app is open: a request to come back waits a day. */
const ACCOUNT_MS = 5 * 60 * 1000;

/** A keyboard is at hand, so a field can take the focus without one rising over the screen. */
const keyboardAtHand = () => matchMedia("(pointer: fine)").matches;

/**
 * The shell: the list and the open conversation side by side where there is room, one at a time where there is not.
 */
export function App() {
	const say = useWords(all);
	const [list, setList] = useState<Listing>();
	const [team, setTeam] = useState<Team>({ agents: [], computers: [] });
	const [core, setCore] = useState<{ limits: Limits; drafts: Drafts }>();
	const [drafted, setDrafted] = useState<ReadonlySet<Field>>(new Set());
	const [stopped, setStopped] = useState<Why>();
	const [connection, setConnection] = useState<Connection>("connecting");
	const [since, setSince] = useState<number>();
	const [standing, setStanding] = useState<Standing>({ pending: [], kept: 0 });
	/** Who is signed in, for the person to see. */
	const [me, setMe] = useState<Account>();
	const route = useRoute();
	const { settings, jobs, open, close, openJobs, openSettings, openPage, openModels, closeSettings } = route;
	const computer = useThisComputer(team.computers);
	const newAgent = useCallback(() => open({ making: true }), [open]);
	const firstUse = useFirstUse({
		computer,
		computers: team.computers,
		agents: team.agents,
		onModels: openModels,
		onNewAgent: newAgent,
	});

	useEffect(() => {
		let live = true;
		const failed = (error: unknown) => {
			// A session that ended brings the signed-out screen by itself.
			if (live && error !== "signed_out") setStopped(reason(error));
		};
		Promise.all([readLimits(), keptDrafts()]).then(([limits, kept]) => {
			if (live) setCore({ limits, drafts: new Drafts(kept, setDrafted) });
		}, failed);
		const stopList = watchList(setList, failed);
		// Without it the conversations still read: agents are only named and drawn from it.
		const stopTeam = watchTeam(setTeam, () => {});
		const stopStanding = watchStanding(setStanding, failed);
		let online = false;
		const stopConnection = watchConnection((now) => {
			setConnection(now);
			// What is on the screen is as it was when the line was lost.
			if (now === "online") setSince(undefined);
			else if (online && now !== "connecting") setSince(Date.now());
			online = now === "online" || (online && now === "connecting");
		}, failed);
		return () => {
			live = false;
			stopList();
			stopTeam();
			stopStanding();
			stopConnection();
		};
	}, []);

	// With a line: offline there is nobody to ask. Again on coming back to the app and every so often, for what happens
	// to the account from elsewhere.
	const online = connection === "online";
	const readMe = useCallback(() => {
		readAccount().then(setMe, () => {});
	}, []);
	useEffect(() => {
		if (!online) return;
		readMe();
		addEventListener("focus", readMe);
		const timer = window.setInterval(readMe, ACCOUNT_MS);
		return () => {
			removeEventListener("focus", readMe);
			window.clearInterval(timer);
		};
	}, [online, readMe]);

	const ready = !!list && !!core;
	useEffect(() => {
		if (ready) return;
		const timer = window.setTimeout(() => setStopped((why) => why ?? "broken"), ANSWER_MS);
		return () => window.clearTimeout(timer);
	}, [ready]);

	const chats = useMemo(() => chatsOf(list?.conversations ?? []), [list]);
	const chatIds = useMemo(() => new Set(chats.values()), [chats]);
	/** The agent whose chat is in view, or for whom a job is being begun. */
	const asked = team.agents.find((one) => one.id === route.agent);
	const talk = route.talk ?? (!route.fresh && asked ? chats.get(asked.id) : undefined);
	const listed = useMemo(() => list?.conversations.find((c) => c.id === talk), [list, talk]);
	// A colleague's agent is not of this person's team: the conversation says who it is.
	const agent = team.agents.find((one) => one.id === listed?.agent) ?? listed?.worker ?? undefined;
	const isChat = !!listed?.chat;
	/** What is in view, for the focus to follow. */
	const view = route.talk ?? (route.fresh ? "new" : route.making ? "agent" : (asked?.id ?? null));
	const openTalk = useCallback((id: ConversationId) => open({ talk: id }), [open]);
	// A job asked from a chat remembers it.
	const from = isChat ? talk : undefined;
	const newJob = useCallback(
		() =>
			open({
				fresh: true,
				...(agent || asked ? { agent: (agent ?? asked)?.id as AgentId } : {}),
				...(from ? { origin: from } : {}),
			}),
		[open, agent, asked, from],
	);

	const returned = useMemo(() => list?.returned.filter((r) => r.conversation === talk) ?? [], [list, talk]);
	/** Started a moment ago, and maybe not in the list yet. */
	const fresh = useRef<ConversationId>(undefined);
	const seen = useRef<ConversationId>(undefined);
	if (listed) seen.current = listed.id;
	const gone = !!talk && !!list && !listed && (seen.current === talk || fresh.current !== talk);

	const drafts = core?.drafts;
	const rewriteAsNew = useCallback(
		(back: Returned) => {
			if (drafts) writeAsNew(drafts, list?.returned ?? [back], back).catch(() => {});
			close();
		},
		[list, drafts, close],
	);

	// Escape goes back to the list, unless something in front of the page took it.
	useEffect(() => {
		const key = (event: KeyboardEvent) => {
			// Escape that ends the composing of a character is not about the conversation.
			if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
			if (document.querySelector("dialog[open]")) return;
			if (history.state?.settings) history.back();
			else close();
		};
		addEventListener("keydown", key);
		return () => removeEventListener("keydown", key);
	}, [close]);

	// Alt and a number changes agent, Alt and N starts a job. By the place of the key: with Alt a system may write
	// another character, and AltGr, which counts as Ctrl with Alt, is left to writing.
	useEffect(() => {
		const key = (event: KeyboardEvent) => {
			if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat) return;
			if (document.querySelector("dialog[open]")) return;
			const number = /^Digit(\d)$/.exec(event.code)?.[1];
			const to = number && number !== "0" ? team.agents[Number(number) - 1] : undefined;
			// In a field, a system may write a character with these keys, as a Mac does: then it is the character.
			const typing = event.target instanceof Element && event.target.closest("input, textarea, [contenteditable]");
			if (typing && event.key.toLowerCase() !== (number ?? "n")) return;
			if (to) open({ agent: to.id });
			else if (number === "0") close();
			else if (event.code === "KeyN") newJob();
			else return;
			event.preventDefault();
		};
		addEventListener("keydown", key);
		return () => removeEventListener("keydown", key);
	}, [team.agents, open, close, newJob]);

	// Into settings and out of them, the button that was pressed is gone: the focus goes to the title.
	const inSettings = !!settings;
	const wasInSettings = useRef(inSettings);
	useLayoutEffect(() => {
		if (inSettings !== wasInSettings.current) heading.current?.focus();
		wasInSettings.current = inSettings;
	}, [inSettings]);

	// The focus follows: into a conversation, and back to its row where that is on the screen.
	const heading = useRef<HTMLHeadingElement>(null);
	const before = useRef(view);
	useLayoutEffect(() => {
		if (view === before.current) return;
		const from = before.current;
		before.current = view;
		if (view) {
			if (!keyboardAtHand()) heading.current?.focus();
			return;
		}
		const row = from ? document.getElementById(rowId(from as ConversationId))?.querySelector("button") : null;
		if (row?.offsetParent) row.focus();
		else heading.current?.focus();
	}, [view]);

	// An agent with no chat yet has one as soon as it is opened, also with no line.
	const wanted = asked && !route.fresh && !route.talk && list && !chats.has(asked.id) ? asked.id : undefined;
	const [noChat, setNoChat] = useState<AgentId>();
	useEffect(() => {
		if (wanted) openChat(wanted).catch(() => setNoChat(wanted));
	}, [wanted]);

	// What ended in the conversation on screen has been seen, once the window can be seen.
	const showing = talk && !settings && !jobs ? talk : undefined;
	const unseen = listed?.unseen?.n;
	const behind = listed?.behind;
	// biome-ignore lint/correctness/useExhaustiveDependencies: another end, or having caught up, asks again
	useEffect(() => {
		if (!showing || unseen === undefined) return;
		const tell = () => {
			if (document.visibilityState === "visible") markSeen(showing).catch(() => {});
		};
		tell();
		document.addEventListener("visibilitychange", tell);
		return () => document.removeEventListener("visibilitychange", tell);
	}, [showing, unseen, behind]);

	if (stopped) return <Stopped why={stopped} />;
	if (!list || !core) return null;

	const unsent = list.conversations.reduce((n, c) => n + c.unsent, 0);
	/** The list of jobs is all there is: where there is room for it beside, there is no button that asks for it. */
	const listing = !!jobs && !settings;
	const title = settings
		? say.settings
		: listing
			? say.jobs
			: talk
				? // A chat has no title of its own: it is named by its agent.
					((listed?.chat ? agent?.name : listed?.title) ?? say.conversation)
				: route.fresh
					? say.job
					: route.making
						? say.agent
						: (asked?.name ?? "Vera");
	// A chat is named by its agent, at the top: only what is beside one has a title to read.
	const titled = !!settings || (!listing && (!!route.fresh || !!route.making || (!!talk && !isChat)));
	// What a message field offers to work in.
	const folders = { computers: team.computers, jobs: list.conversations, here: computer };
	const start = {
		spaces: list.spaces,
		agents: team.agents,
		drafts: core.drafts,
		limits: core.limits,
		focus: keyboardAtHand(),
		onStarted: (conversation: ConversationId, withAgent: AgentId | undefined) => {
			fresh.current = conversation;
			// Words to a chat stay in the chat, which is reached by its agent; a job by itself.
			const toChat = !route.fresh && withAgent;
			open(toChat ? { agent: withAgent } : { talk: conversation });
		},
	};
	const heads = (
		<div className={titled ? look.titled : "unseen"}>
			{titled && (
				<IconButton
					icon="back"
					label={say.back}
					className={look.back ?? ""}
					// Where the list stands beside the page, back leaves settings; where not, it goes to the list first.
					onClick={() => (settings ? (settings.page ? history.back() : closeSettings()) : close())}
				/>
			)}
			<h1 ref={heading} tabIndex={-1}>
				{title}
			</h1>
			{settings && <IconButton icon="close" label={say.close} className={look.close ?? ""} onClick={closeSettings} />}
		</div>
	);
	return (
		<div className={look.app} data-jobs={listing ? "" : undefined} data-settings={settings ? "" : undefined}>
			<header>
				<div className={look.header}>
					<Top
						agents={team.agents}
						list={list}
						current={settings ? undefined : route.making ? "new" : view ? (agent?.id ?? asked?.id) : "today"}
						onToday={close}
						onAgent={(id) => open({ agent: id })}
						onNewAgent={newAgent}
					/>
					<div className={look.right}>
						{!settings && (
							<Button
								className={look.jobs}
								aria-label={say.jobs}
								aria-expanded={!!jobs}
								onClick={() => (jobs ? history.back() : openJobs())}
							>
								<Icon name="jobs" />
								<span>{say.jobs}</span>
							</Button>
						)}
						<Menu
							label={say.you}
							end
							items={[
								...(me
									? [
											{
												id: "you",
												label: me.name,
												detail: me.email,
												art: <Icon name="person" />,
												onSelect: () => {
													openSettings();
													openPage("ways");
												},
											},
										]
									: []),
								{
									id: "settings",
									label: say.settings,
									art: <Icon name="gear" />,
									...(standing.pending.length ? { detail: say.undone(standing.pending.length) } : {}),
									onSelect: openSettings,
								},
							]}
							trigger={(button) => (
								<button type="button" {...button} className={look.me} aria-label={say.you}>
									{me ? me.name.charAt(0).toUpperCase() : <Icon name="person" />}
								</button>
							)}
						/>
					</div>
				</div>
				<div className={look.bar}>
					<ConnectionBar connection={connection} unsent={unsent} sent={list.sent} />
					{me && <Warnings me={me} onChanged={readMe} />}
				</div>
			</header>
			<div className={settings ? look.sheet : look.columns}>
				{settings ? (
					<main className={look.stage}>
						{heads}
						<Settings
							page={settings.page}
							team={settings.team}
							onPage={openPage}
							list={list}
							drafts={drafted.size}
							standing={standing}
							computer={computer}
						/>
					</main>
				) : (
					<>
						<Jobs
							list={list}
							agents={team.agents}
							chats={chatIds}
							drafted={drafted}
							current={talk ?? null}
							since={since}
							onOpen={openTalk}
							onNew={newJob}
							onRewrite={rewriteAsNew}
						/>
						<main className={look.stage} data-talk={talk}>
							{heads}
							{talk ? (
								<Talk
									key={talk}
									id={talk}
									listed={listed}
									agent={agent}
									computers={team.computers}
									folders={folders}
									gone={gone}
									returned={returned}
									drafts={core.drafts}
									limits={core.limits}
									connection={connection}
									focus={keyboardAtHand()}
									onRewriteAsNew={rewriteAsNew}
									onModels={openModels}
								/>
							) : route.making ? (
								// Its chat takes the place of the form, and back goes to where it was asked.
								<NewAgent onMade={(made) => open({ agent: made })} />
							) : route.fresh ? (
								<div className={look.start}>
									<Start
										{...start}
										key={`job-${asked?.id}`}
										fixed={asked}
										origin={route.origin}
										folders={folders}
										job
									/>
								</div>
							) : asked ? (
								// The chat is on its way. Where it could not be made, the field still takes the words.
								noChat === asked.id && (
									<div className={look.start}>
										<Start {...start} key={asked.id} fixed={asked} folders={folders} />
									</div>
								)
							) : (
								<>
									<Today
										list={list}
										agents={team.agents}
										connection={connection}
										onOpen={(id) => open({ talk: id })}
										onUnsent={openJobs}
										onModels={openModels}
										first={firstUse}
									/>
									<Start {...start} me={me} folders={folders} />
								</>
							)}
						</main>
					</>
				)}
			</div>
		</div>
	);
}
