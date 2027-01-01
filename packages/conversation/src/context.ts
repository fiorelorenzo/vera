import type { Decision, Detail, HelperNow, Reply, RequestId, Running } from "@vera/client";
import type { Look } from "@vera/ui";
import { createContext, useContext } from "react";

/** What the person can do about the work. Each resolves once it is safe in the core. */
export type Actions = {
	decide(request: RequestId, decision: Decision): Promise<void>;
	answer(request: RequestId, replies: Reply[]): Promise<void>;
	leave(request: RequestId): Promise<void>;
	/** `null` without a line to the server. */
	openStep(step: string): Promise<Detail | null>;
	stopRunning(running: string): Promise<void>;
};

/** What changes while the work goes on. Only what draws it listens, so that a long conversation is not drawn again. */
export type Live = {
	actions: Actions;
	/** The name of the agent, and how it looks. */
	agent: string;
	look: Look;
	offline: boolean;
	/** The computer the conversation runs on, when one has it. */
	computer: string | undefined;
	/** Requests answered here, on their way to the server. */
	sending: ReadonlySet<RequestId>;
	/** Requests whose answer the server refused. */
	refused: ReadonlySet<RequestId>;
	helpers: readonly HelperNow[];
	/** The first line of what each helper was asked, by its name. */
	tasks: ReadonlyMap<string, string>;
	behind: readonly Running[];
	/** What is stopping, on its way to the server. */
	stopping: ReadonlySet<string>;
};

export const LiveContext = createContext<Live | null>(null);

export function useLive(): Live {
	const live = useContext(LiveContext);
	if (!live) throw new Error("the work is drawn inside a LiveContext");
	return live;
}
