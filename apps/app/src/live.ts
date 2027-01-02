/** What the cards of a conversation need to answer an agent, for whoever draws them. */
import {
	type Agent,
	answer,
	answerOffer,
	type ConversationId,
	decide,
	dismissQuestion,
	goOnJob,
	openStep,
	type RequestId,
	stopRunning,
	stop as stopWork,
	type Work,
	type WorkState,
	workIn,
} from "@vera/client";
import { type Actions, type Live, onWay, tasksOf } from "@vera/conversation";
import { useMemo } from "react";
import type { useNewFolder } from "./Folder";

export const NO_STATE: WorkState = {
	pending: [],
	never_read: [],
	aside: [],
	behind: [],
	now: null,
	sending: [],
	refused: [],
};

/** An agent that is no longer in the team. */
const NOBODY: Agent["look"] = { colour: "sand", character: "pebble" };

export function useLive(
	conversation: ConversationId,
	{
		name,
		look,
		work,
		state,
		offline,
		yours,
		openModels,
		openChanges,
		openLink,
		resumesAt,
		newFolder,
	}: {
		/** The name of the agent, and how it looks when it is still there. */
		name: string;
		look: Agent["look"] | undefined;
		work: readonly Work[];
		state: WorkState;
		offline: boolean;
		yours: boolean;
		/** To the person's model accounts. */
		openModels: Live["openModels"];
		openChanges?: Live["openChanges"] | undefined;
		openLink?: Live["openLink"] | undefined;
		/** When the plan the work waits for restarts. */
		resumesAt: number | null;
		/** The folder picker of the computer the app runs on. */
		newFolder: Pick<ReturnType<typeof useNewFolder>, "computer" | "pick" | "busy">;
	},
): Live {
	const actions: Actions = useMemo(
		() => ({
			decide: (request, decision) => decide(conversation, request, decision),
			answer: (request, replies) => answer(conversation, request, replies),
			answerOffer: (request, given) => answerOffer(conversation, request, given),
			workIn: (request, folder) => workIn(conversation, request, folder),
			leave: (request) => dismissQuestion(conversation, request),
			openStep: (step) => openStep(conversation, step),
			stopRunning: (running) => stopRunning(conversation, running),
			goOnPaid: (always) => goOnJob(conversation, always),
			stopWaiting: () => stopWork(conversation),
		}),
		[conversation],
	);
	const tasks = useMemo(() => tasksOf(work), [work]);
	// The last line of an account, while the job waits for it or while nothing was done since.
	const stopped = useMemo(() => {
		for (let at = work.length - 1; at >= 0; at--) {
			const one = work[at];
			if (one?.did === "turn" && resumesAt === null) return undefined;
			if (one?.did === "notice" && one.notice.notice === "account") return one.notice;
		}
		return undefined;
	}, [work, resumesAt]);
	return useMemo(() => {
		const going = onWay(state);
		return {
			actions,
			agent: name,
			look: look ?? NOBODY,
			offline,
			computer: state.now?.computer?.name,
			folders: state.now?.computer
				? {
						computer: state.now.computer.id,
						shared: (state.now.computer.machine?.folders ?? [])
							.filter((folder) => folder.work && !folder.missing && !folder.usual)
							// With no protection there is no copy: a project is written in like any folder.
							.map((folder) => ({
								path: folder.path,
								copy: folder.repository && !state.now?.computer?.missing,
							})),
					}
				: undefined,
			chooser:
				newFolder.computer !== undefined && newFolder.computer === state.now?.computer?.id
					? { pick: newFolder.pick, busy: newFolder.busy }
					: undefined,
			sending: going.requests,
			refused: new Map(
				state.refused.flatMap(({ send }): [RequestId, string][] =>
					send.do === "decide" ||
					send.do === "answer" ||
					send.do === "dismiss" ||
					send.do === "work_in" ||
					send.do === "answer_offer"
						? [[send.request, send.action]]
						: [],
				),
			),
			yours,
			openModels,
			openChanges,
			openLink,
			stopped,
			resumesAt,
			helpers: state.now?.helpers ?? [],
			tasks,
			behind: state.behind,
			stopping: going.running,
		};
	}, [
		actions,
		name,
		look,
		offline,
		state,
		tasks,
		yours,
		openModels,
		openChanges,
		openLink,
		stopped,
		resumesAt,
		newFolder.computer,
		newFolder.pick,
		newFolder.busy,
	]);
}
