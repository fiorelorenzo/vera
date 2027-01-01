/** What the cards of a conversation need to answer an agent, for whoever draws them. */
import {
	type Agent,
	answer,
	type ConversationId,
	decide,
	dismissQuestion,
	openStep,
	type RequestId,
	stopRunning,
	type Work,
	type WorkState,
} from "@vera/client";
import { type Actions, type Live, onWay, tasksOf } from "@vera/conversation";
import { useMemo } from "react";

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
	},
): Live {
	const actions: Actions = useMemo(
		() => ({
			decide: (request, decision) => decide(conversation, request, decision),
			answer: (request, replies) => answer(conversation, request, replies),
			leave: (request) => dismissQuestion(conversation, request),
			openStep: (step) => openStep(conversation, step),
			stopRunning: (running) => stopRunning(conversation, running),
		}),
		[conversation],
	);
	const tasks = useMemo(() => tasksOf(work), [work]);
	return useMemo(() => {
		const going = onWay(state);
		return {
			actions,
			agent: name,
			look: look ?? NOBODY,
			offline,
			computer: state.now?.computer?.name,
			sending: going.requests,
			refused: new Map(
				state.refused.flatMap(({ send }): [RequestId, string][] =>
					send.do === "decide" || send.do === "answer" || send.do === "dismiss" ? [[send.request, send.action]] : [],
				),
			),
			yours,
			openModels,
			helpers: state.now?.helpers ?? [],
			tasks,
			behind: state.behind,
			stopping: going.running,
		};
	}, [actions, name, look, offline, state, tasks, yours, openModels]);
}
