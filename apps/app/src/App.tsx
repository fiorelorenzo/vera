import {
	type Connection,
	type ConversationId,
	drafts as keptDrafts,
	type Limits,
	type Listing,
	type Returned,
	limits as readLimits,
	type Team,
	watchConnection,
	watchList,
	watchTeam,
} from "@vera/client";
import { Button, Face, Icon, IconButton, useWords, words } from "@vera/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import look from "./App.module.css";
import { writeAsNew } from "./actions";
import { ConnectionBar } from "./ConnectionBar";
import { Conversations, FACE, rowId } from "./Conversations";
import { Drafts, type Field } from "./drafts";
import { Home } from "./Home";
import { useRoute } from "./route";
import { reason, Stopped, type Why } from "./Stopped";
import { Talk } from "./Talk";

const all = words({
	it: { back: "Indietro", new: "Nuova conversazione", conversation: "Conversazione" },
	en: { back: "Back", new: "New conversation", conversation: "Conversation" },
});

/** The core answers from the device: longer than this and it is not going to. */
const ANSWER_MS = 8000;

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
	const { talk, open, close } = useRoute();

	useEffect(() => {
		let live = true;
		const failed = (error: unknown) => {
			if (live) setStopped(reason(error));
		};
		Promise.all([readLimits(), keptDrafts()]).then(([limits, kept]) => {
			if (live) setCore({ limits, drafts: new Drafts(kept, setDrafted) });
		}, failed);
		const stopList = watchList(setList, failed);
		// Without it the conversations still read: agents are only named and drawn from it.
		const stopTeam = watchTeam(setTeam, () => {});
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
			stopConnection();
		};
	}, []);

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
			if (!document.querySelector("dialog[open]")) close();
		};
		addEventListener("keydown", key);
		return () => removeEventListener("keydown", key);
	}, [close]);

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
		<div className={look.app} data-talk={talk ? "" : undefined}>
			<header>
				<div className={look.header}>
					{talk && (
						<>
							<IconButton icon="back" label={say.back} className={look.back ?? ""} onClick={close} />
							<Button className={look.new ?? ""} onClick={close}>
								<Icon name="plus" />
								{say.new}
							</Button>
						</>
					)}
					{talk && agent && (
						<Face
							look={agent.look}
							state={listed?.stands ? FACE[listed.stands] : "ready"}
							size="small"
							name={agent.name}
						/>
					)}
					<h1 ref={heading} tabIndex={-1}>
						{talk ? (listed?.title ?? say.conversation) : "Vera"}
					</h1>
				</div>
				<div className={look.bar}>
					<ConnectionBar connection={connection} unsent={unsent} sent={list.sent} />
				</div>
			</header>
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
						/>
					) : (
						<Home
							spaces={list.spaces}
							agents={team.agents}
							drafts={core.drafts}
							limits={core.limits}
							focus={keyboardAtHand()}
							onStarted={(conversation) => {
								fresh.current = conversation;
								open(conversation);
							}}
						/>
					)}
				</main>
			</div>
		</div>
	);
}
