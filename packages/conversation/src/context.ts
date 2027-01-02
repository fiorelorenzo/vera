import type {
	ComputerId,
	Decision,
	Detail,
	HelperNow,
	JobFolder,
	Notice,
	Reply,
	RequestId,
	Running,
	SpaceId,
} from "@vera/client";
import type { Look } from "@vera/ui";
import { createContext, useContext } from "react";

/** What the person can do about the work. Each resolves once it is safe in the core. */
export type Actions = {
	decide(request: RequestId, decision: Decision): Promise<void>;
	answer(request: RequestId, replies: Reply[]): Promise<void>;
	/** Yes to the folder the agent proposed: the work goes on there. */
	workIn(request: RequestId, folder: JobFolder): Promise<void>;
	/** Yes or no to the rule proposed after a request. */
	answerOffer(request: RequestId, given: boolean): Promise<void>;
	leave(request: RequestId): Promise<void>;
	/** `null` without a line to the server. */
	openStep(step: string): Promise<Detail | null>;
	stopRunning(running: string): Promise<void>;
	/** A job that waits for its plan goes on with what is paid by use: this one, or from now on every one. */
	goOnPaid(always: boolean): Promise<void>;
	/** Takes back the waiting: the job does not start again by itself. */
	stopWaiting(): Promise<void>;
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
	/** The folders that computer shares to work in, for a folder that was shared after the agent proposed it. */
	folders: { computer: ComputerId; shared: readonly { path: string; copy: boolean }[] } | undefined;
	/** The system's folder chooser, where this app runs on that computer; `busy` from the press until it answers. */
	chooser: { pick(take: (folder: JobFolder) => void): void; busy: boolean } | undefined;
	/** Requests answered here, on their way to the server. */
	sending: ReadonlySet<RequestId>;
	/** Requests whose answer the server refused, with the refusal's own id: a second one is news again. */
	refused: ReadonlyMap<RequestId, string>;
	/** The work is the person's to steer: only who gave it may answer, stop or send. */
	yours: boolean;
	/** Goes where the person's model accounts are; with a team, to their yes for it. */
	openModels(team?: SpaceId): void;
	/** Shows what the job changed, beside the conversation. Absent where only its cards are shown. */
	openChanges?: (() => void) | undefined;
	/** Opens an address the person has read. Absent where only cards are shown. */
	openLink?: ((address: string) => void) | undefined;
	/** The line of an account the work still stands at: only its card offers what to do. */
	stopped: Notice | undefined;
	/** When the plan it waits for restarts. */
	resumesAt: number | null;
	helpers: readonly HelperNow[];
	/** The first line of what each helper was asked, by its name. */
	tasks: ReadonlyMap<string, string>;
	behind: readonly Running[];
	/** What is stopping, on its way to the server. */
	stopping: ReadonlySet<string>;
};

/** What tells a step without a result from one that runs. It changes seldom, so that steps are not drawn for nothing. */
export type Status = {
	/** Steps a request of the person is open about. */
	waiting: ReadonlySet<string>;
	/** Something is running now. Nothing when the server has not said. */
	running: boolean | undefined;
};

export const StatusContext = createContext<Status>({ waiting: new Set(), running: true });

export const LiveContext = createContext<Live | null>(null);

export function useLive(): Live {
	const live = useContext(LiveContext);
	if (!live) throw new Error("the work is drawn inside a LiveContext");
	return live;
}
