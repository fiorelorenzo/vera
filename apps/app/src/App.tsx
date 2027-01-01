import {
	type Account,
	type AgentId,
	type Connection,
	type ConversationId,
	drafts as keptDrafts,
	type Limits,
	type Listing,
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
import { Button, Face, Icon, IconButton, Menu, plural, useWords, words } from "@vera/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import look from "./App.module.css";
import { writeAsNew } from "./actions";
import { ConnectionBar } from "./ConnectionBar";
import { Conversations, FACE, rowId } from "./Conversations";
import { Drafts, type Field } from "./drafts";
import { Home } from "./Home";
import { NewAgent } from "./NewAgent";
import { Warnings } from "./Recovery";
import { useRoute } from "./route";
import { Settings } from "./Settings";
import { Start } from "./Start";
import { ANSWER_MS, reason, Stopped, type Why } from "./Stopped";
import { Talk } from "./Talk";
import { useThisComputer } from "./ThisComputer";

const all = words({
	it: {
		back: "Indietro",
		new: "Nuova conversazione",
		conversation: "Conversazione",
		you: "Il tuo menu",
		settings: "Impostazioni",
		newAgent: "Nuovo agente",
		undone: plural({ one: "{n} cosa da finire", other: "{n} cose da finire" }),
	},
	en: {
		back: "Back",
		new: "New conversation",
		conversation: "Conversation",
		you: "Your menu",
		settings: "Settings",
		newAgent: "New agent",
		undone: plural({ one: "{n} thing to finish", other: "{n} things to finish" }),
	},
});

/** How often the account is read again while the app is open: a request to come back waits a day. */
const ACCOUNT_MS = 5 * 60 * 1000;

/** Whether the list of settings' pages is on the screen beside a page, as it is where there is room for both. */
const besideThePage = () => !!document.querySelector("[data-settings-pages]")?.getClientRects().length;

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
	const { talk, settings, making, open, close, openSettings, openPage, openModels, openNewAgent, made, closeSettings } =
		useRoute();
	const computer = useThisComputer(team.computers);
	/** The agent made a moment ago, chosen where the next conversation starts. */
	const [preferred, setPreferred] = useState<AgentId>();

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

	const listed = useMemo(() => list?.conversations.find((c) => c.id === talk), [list, talk]);
	// A colleague's agent is not of this person's team: the conversation says who it is.
	const agent = team.agents.find((one) => one.id === listed?.agent) ?? listed?.worker ?? undefined;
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
			if (history.state?.settings || history.state?.making) history.back();
			else close();
		};
		addEventListener("keydown", key);
		return () => removeEventListener("keydown", key);
	}, [close]);

	// Into settings and out of them, the button that was pressed is gone: the focus goes to the title.
	const inSettings = !!settings;
	const wasInSettings = useRef(inSettings);
	useLayoutEffect(() => {
		if (inSettings !== wasInSettings.current) heading.current?.focus();
		wasInSettings.current = inSettings;
	}, [inSettings]);

	// The focus follows: into a conversation, and back to its row.
	const heading = useRef<HTMLHeadingElement>(null);
	const before = useRef(talk);
	useLayoutEffect(() => {
		if (talk === before.current) return;
		if (talk) {
			if (!keyboardAtHand()) heading.current?.focus();
		} else if (before.current) document.getElementById(rowId(before.current))?.querySelector("button")?.focus();
		before.current = talk;
	}, [talk]);

	if (stopped) return <Stopped why={stopped} />;
	if (!list || !core) return null;

	const unsent = list.conversations.reduce((n, c) => n + c.unsent, 0);
	return (
		<div
			className={look.app}
			data-talk={talk && !settings && !making ? "" : undefined}
			data-settings={settings || making ? "" : undefined}
		>
			<header>
				<div className={look.header}>
					{settings ? (
						<IconButton
							icon="back"
							label={say.back}
							className={look.back ?? ""}
							// Where the list stands beside the page, back leaves settings; where not, it goes to the list first.
							onClick={() => (!settings.page || besideThePage() ? closeSettings() : history.back())}
						/>
					) : making ? (
						<IconButton icon="back" label={say.back} className={look.back ?? ""} onClick={() => history.back()} />
					) : (
						talk && (
							<>
								<IconButton icon="back" label={say.back} className={look.back ?? ""} onClick={close} />
								<Button className={look.new ?? ""} onClick={close}>
									<Icon name="plus" />
									{say.new}
								</Button>
							</>
						)
					)}
					{!settings && !making && talk && agent && (
						<Face
							look={agent.look}
							state={listed?.stands ? FACE[listed.stands] : "ready"}
							size="small"
							name={agent.name}
						/>
					)}
					<h1 ref={heading} tabIndex={-1}>
						{settings ? say.settings : making ? say.newAgent : talk ? (listed?.title ?? say.conversation) : "Vera"}
					</h1>
					{!settings && !making && (
						<div className={look.you}>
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
										...(standing.pending.length ? { detail: say.undone(standing.pending.length) } : {}),
										onSelect: openSettings,
									},
									{ id: "agent", label: say.newAgent, onSelect: openNewAgent },
								]}
								trigger={(button) => <IconButton {...button} icon="person" label={say.you} />}
							/>
						</div>
					)}
				</div>
				<div className={look.bar}>
					<ConnectionBar connection={connection} unsent={unsent} sent={list.sent} />
					{me && <Warnings me={me} onChanged={readMe} />}
				</div>
			</header>
			{settings ? (
				<main className={look.stage}>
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
			) : making ? (
				<main className={look.stage}>
					<NewAgent
						onMade={(agent) => {
							setPreferred(agent);
							made();
						}}
					/>
				</main>
			) : (
				<div className={look.columns}>
					<Conversations
						list={list}
						agents={team.agents}
						drafted={drafted}
						current={talk}
						since={since}
						onOpen={open}
						onRewrite={rewriteAsNew}
					/>
					<main className={look.stage}>
						{talk ? (
							<Talk
								key={talk}
								id={talk}
								listed={listed}
								agent={agent}
								computers={team.computers}
								gone={gone}
								returned={returned}
								drafts={core.drafts}
								limits={core.limits}
								connection={connection}
								focus={keyboardAtHand()}
								onRewriteAsNew={rewriteAsNew}
								onModels={openModels}
							/>
						) : (
							<Home
								spaces={list.spaces}
								agents={team.agents}
								preferred={preferred}
								start={
									<Start
										computer={computer}
										computers={team.computers}
										agents={team.agents}
										onModels={openModels}
										onNewAgent={openNewAgent}
									/>
								}
								drafts={core.drafts}
								limits={core.limits}
								focus={keyboardAtHand()}
								me={me}
								onStarted={(conversation) => {
									fresh.current = conversation;
									open(conversation);
								}}
							/>
						)}
					</main>
				</div>
			)}
		</div>
	);
}
