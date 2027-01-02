import {
	type Agent,
	type Connection,
	dismiss,
	type Listed,
	type RequestId,
	type SpaceId,
	type Work,
	type WorkState,
	watchWork,
} from "@vera/client";
import { asking, LiveContext, named, Request } from "@vera/conversation";
import { announce, Notice, Skeleton, useWaiting, useWords, words } from "@vera/ui";
import { Fragment, useEffect, useState } from "react";
import { type Folders, useNewFolder } from "./Folder";
import { NO_STATE, useLive } from "./live";

const all = words({
	it: {
		refused: "La tua risposta non è valsa.",
		close: "Chiudi avviso",
		reading: "Leggo la richiesta…",
		unread: "La richiesta non si è potuta leggere.",
		retry: "Riprova",
	},
	en: {
		refused: "Your answer did not count.",
		close: "Close the notice",
		reading: "Reading the request…",
		unread: "The request could not be read.",
		retry: "Retry",
	},
});

type Asking = Extract<Work, { did: "request" }>;

/** What an agent waits for, answered where it is read: the same card as in its conversation. */
export function Asked({
	talk,
	agent,
	name,
	connection,
	over,
	onModels,
	folders,
}: {
	talk: Listed;
	agent: Agent | undefined;
	/** What the agent is called where it is no longer there. */
	name: string;
	connection: Connection;
	/** The screen has moved on: only what became of its request is said. */
	over: boolean;
	onModels(team?: SpaceId): void;
	folders: Folders;
}) {
	const say = useWords(all);
	const [watched, setWork] = useState<{ work: readonly Work[]; state: WorkState }>();
	const { work, state } = watched ?? { work: [], state: NO_STATE };
	/** The request could not be read here: said, with another try. */
	const [failed, setFailed] = useState(false);
	const [tries, setTries] = useState(0);
	const reading = useWaiting(!over && !watched && !failed);
	useEffect(() => {
		if (failed) announce(say.unread);
	}, [failed, say]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: another try watches again
	useEffect(() => {
		setFailed(false);
		return watchWork(
			talk.id,
			(work, state) => setWork({ work, state }),
			() => setFailed(true),
		);
	}, [talk.id, tries]);
	const newFolder = useNewFolder(folders);
	const live = useLive(talk.id, {
		name: agent?.name ?? name,
		look: agent?.look,
		work,
		state,
		offline: connection !== "online",
		yours: talk.yours,
		openModels: onModels,
		resumesAt: talk.resumes_at,
		newFolder,
	});

	/** The request on the card, and the one that was there before it. */
	const [shown, setShown] = useState<{ now?: RequestId; before?: RequestId }>({});
	const find = (id: RequestId | undefined) =>
		work.find((one): one is Asking => one.did === "request" && one.request === id);
	// While the one on show waits, it stays: another that arrives does not take its place under the finger.
	const there = find(shown.now);
	const open = there && !there.closed ? there : asking(work);
	if (open && open.request !== shown.now) setShown({ now: open.request, ...(shown.now ? { before: shown.now } : {}) });
	const last = find(open ? shown.before : shown.now);
	// Every answer that did not count is said, not only the last: two quick ones may both be refused.
	const lost = state.refused.flatMap(({ send }) => {
		const of =
			send.do === "decide" || send.do === "answer" || send.do === "dismiss" || send.do === "work_in"
				? find(send.request)
				: undefined;
		return of?.closed && "action" in send ? [{ of, action: send.action }] : [];
	});
	const card = (one: Asking) => {
		const step = one.ask.kind === "permission" ? one.ask.step : null;
		const ran = step === null ? undefined : work.find((item) => item.did === "step" && item.step === step);
		return (
			// By its request: what was chosen on one card is never carried to another.
			<Request
				key={one.request}
				request={one.request}
				ask={one.ask}
				closed={one.closed}
				tool={ran?.did === "step" ? ran.tool : one.ask.kind === "permission" ? named(one.ask.call) : undefined}
			/>
		);
	};
	return (
		<LiveContext value={live}>
			{newFolder.dialogs}
			{/* The yes is the colour of the agent, as in its conversation. */}
			<div data-colour={agent?.look.colour}>
				{last?.closed && !lost.some(({ of }) => of === last) && card(last)}
				{lost.map(({ of, action }) => (
					<Fragment key={action}>
						{card(of)}
						<Notice
							tone="warning"
							action={{
								label: say.close,
								icon: "close",
								onAct: () => void dismiss({ kind: "action", conversation: talk.id, action }),
							}}
						>
							{say.refused}
						</Notice>
					</Fragment>
				))}
				{reading ? (
					<Skeleton of="card" label={say.reading} />
				) : failed && !over ? (
					<Notice tone="warning" action={{ label: say.retry, icon: "renew", onAct: () => setTries(tries + 1) }}>
						{say.unread}
					</Notice>
				) : (
					!over && open && card(open)
				)}
			</div>
		</LiveContext>
	);
}
