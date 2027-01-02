/** Agents: what they do in a conversation, what the person does about it, and the computers they run on. */
import { invoke } from "@tauri-apps/api/core";
import type { AgentId } from "./generated/AgentId";
import type { ConversationId } from "./generated/ConversationId";
import type { Decision } from "./generated/Decision";
import type { Detail } from "./generated/Detail";
import type { FileDiff } from "./generated/FileDiff";
import type { JobFolder } from "./generated/JobFolder";
import type { Look } from "./generated/Look";
import type { MessageId } from "./generated/MessageId";
import type { Mode } from "./generated/Mode";
import type { Reach } from "./generated/Reach";
import type { Reply } from "./generated/Reply";
import type { RequestId } from "./generated/RequestId";
import type { Reviewed } from "./generated/Reviewed";
import type { SpaceId } from "./generated/SpaceId";
import type { Team } from "./generated/Team";
import type { Work } from "./generated/Work";
import type { WorkChange } from "./generated/WorkChange";
import type { WorkState } from "./generated/WorkState";
import { type Failed, type Stop, watch } from "./watch";

export type { Act } from "./generated/Act";
export type { Agent } from "./generated/Agent";
export type { AgentId } from "./generated/AgentId";
export type { Ask } from "./generated/Ask";
export type { Branch } from "./generated/Branch";
export type { ChangedFile } from "./generated/ChangedFile";
export type { Character } from "./generated/Character";
export type { Choice } from "./generated/Choice";
export type { Closed } from "./generated/Closed";
export type { Colour } from "./generated/Colour";
export type { Computer } from "./generated/Computer";
export type { ComputerId } from "./generated/ComputerId";
export type { Decision } from "./generated/Decision";
export type { Described } from "./generated/Described";
export type { Detail } from "./generated/Detail";
export type { Did } from "./generated/Did";
export type { Doing } from "./generated/Doing";
export type { Figure } from "./generated/Figure";
export type { FileDiff } from "./generated/FileDiff";
export type { FromDevice } from "./generated/FromDevice";
export type { Grounds } from "./generated/Grounds";
export type { HelperNow } from "./generated/HelperNow";
export type { HelperState } from "./generated/HelperState";
export type { How } from "./generated/How";
export type { Hunk } from "./generated/Hunk";
export type { JobFolder } from "./generated/JobFolder";
export type { Later } from "./generated/Later";
export type { Leaving } from "./generated/Leaving";
export type { Line } from "./generated/Line";
export type { Look } from "./generated/Look";
export type { Missing } from "./generated/Missing";
export type { Mode } from "./generated/Mode";
export type { Notice } from "./generated/Notice";
export type { Now } from "./generated/Now";
export type { Paid } from "./generated/Paid";
export type { Pending } from "./generated/Pending";
export type { Progress } from "./generated/Progress";
export type { Query } from "./generated/Query";
export type { RefusedAction } from "./generated/RefusedAction";
export type { Reply } from "./generated/Reply";
export type { RequestId } from "./generated/RequestId";
export type { Review } from "./generated/Review";
export type { Reviewed } from "./generated/Reviewed";
export type { Rule } from "./generated/Rule";
export type { RuleId } from "./generated/RuleId";
export type { Running } from "./generated/Running";
export type { Same } from "./generated/Same";
export type { SharedFolder } from "./generated/SharedFolder";
export type { StepResult } from "./generated/StepResult";
export type { Team } from "./generated/Team";
export type { Usage } from "./generated/Usage";
export type { Where } from "./generated/Where";
export type { Without } from "./generated/Without";
export type { Work } from "./generated/Work";
export type { WorkState } from "./generated/WorkState";

/** Makes an agent of the person's own: it is in the team as soon as the server has it. */
export const createAgent = (name: string, look: Look) => invoke<AgentId>("create_agent", { name, look });
/** Changes how an agent looks: a character, one or two characters, or a small picture. */
export const changeLook = (agent: AgentId, look: Look) => invoke<void>("change_look", { agent, look });

/** The agents the person can give work to and their computers: now, and again whenever they change. */
export const watchTeam = (on: (team: Team) => void, failed: Failed): Stop => watch("watch_team", {}, on, failed);

/**
 * What the agent does in a conversation, in order, and what stands now beside it. Each thing comes after the message
 * named by its `after`. One that did not change is the same object as before.
 */
export function watchWork(
	conversation: ConversationId,
	on: (work: readonly Work[], state: WorkState) => void,
	failed: Failed,
): Stop {
	let work: Work[] = [];
	let state: WorkState = { pending: [], never_read: [], aside: [], behind: [], now: null, sending: [], refused: [] };
	const apply = (changes: WorkChange[]) => {
		let next = work.slice();
		for (const change of changes) {
			if (change.change === "earlier") {
				next = change.work.concat(next);
			} else if (change.change === "from") {
				next.length = change.from;
				for (const one of change.work) next.push(one);
			} else if (change.change === "set") {
				next[change.at] = change.work;
			} else {
				state = change.state;
			}
		}
		work = next;
		on(work, state);
	};
	return watch("watch_work", { conversation }, apply, failed);
}

/**
 * Starts a job, a conversation in which an agent works. `origin` is the conversation it is started from, if one is,
 * and `folder` where it works: nothing leaves it to the computer.
 */
export const startWith = (
	space: SpaceId,
	title: string,
	reach: Reach,
	agent: AgentId,
	origin?: ConversationId,
	folder?: JobFolder,
) => invoke<ConversationId>("start_with", { space, title, reach, agent, origin, folder });

/**
 * The person's chat with an agent: the one there is, or one started now. Every device of theirs starts the same one,
 * also without a line.
 */
export const chat = (agent: AgentId) => invoke<ConversationId>("chat", { agent });

/**
 * The person was shown the conversation: what ended in it is no longer `unseen`, on any of their devices. While the end
 * is not on this device yet nothing happens, so it is called for as long as the conversation on screen is `unseen`,
 * also after it catches up (`behind`).
 */
export const seen = (conversation: ConversationId) => invoke<void>("seen", { conversation });

/** Writes a message that waits until the agent's work in hand is done. `say` instead corrects the work at once. */
export const queue = (conversation: ConversationId, text: string, field: ConversationId | null) =>
	invoke<MessageId>("queue", { conversation, text, field });

/** Lets a queued message enter the work now. */
export const sendNow = (conversation: ConversationId, message: MessageId) =>
	invoke<void>("send_now", { conversation, message });

/** Takes back a message the agent has not read. */
export const takeBack = (conversation: ConversationId, message: MessageId) =>
	invoke<void>("take_back", { conversation, message });

/** Stops the agent's work and keeps what was done. */
export const stop = (conversation: ConversationId) => invoke<void>("stop", { conversation });

/** Yes or no to the call of one permission, once. Until the server has it, it is in `sending`. */
export const decide = (conversation: ConversationId, request: RequestId, decision: Decision) =>
	invoke<void>("decide", { conversation, request, decision });

/** Yes to the folder the agent proposed in a request: the work goes on there. */
export const workIn = (conversation: ConversationId, request: RequestId, folder: JobFolder) =>
	invoke<void>("work_in", { conversation, request, folder });

/** Yes or no to the rule proposed after a request. */
export const answerOffer = (conversation: ConversationId, request: RequestId, given: boolean) =>
	invoke<void>("answer_offer", { conversation, request, given });

export const answer = (conversation: ConversationId, request: RequestId, answers: Reply[]) =>
	invoke<void>("answer", { conversation, request, answers });

/** Leaves a question without an answer. */
export const dismissQuestion = (conversation: ConversationId, request: RequestId) =>
	invoke<void>("dismiss_question", { conversation, request });

/** Changes how much the agent of a conversation does before it asks, from its next call. */
export const setMode = (conversation: ConversationId, mode: Mode) => invoke<void>("set_mode", { conversation, mode });

/** Where the agent works from its next words: a folder of the computer that has the conversation, or its usual one. */
export const setFolder = (conversation: ConversationId, folder: JobFolder | null) =>
	invoke<void>("set_folder", { conversation, folder });

/** Stops one thing that runs behind. */
export const stopRunning = (conversation: ConversationId, running: string) =>
	invoke<void>("stop_running", { conversation, running });

/** The whole input and output of a step that was shortened. `null` without a line to the server. */
export const openStep = (conversation: ConversationId, step: string) =>
	invoke<Detail | null>("open_step", { conversation, step });

/** What the job of a conversation changed, as its computer last said it. `null` without a line to the server. */
export const review = (conversation: ConversationId) => invoke<Reviewed | null>("review", { conversation });

/**
 * The difference of one file of it, from the computer: `null` without a line or when the computer cannot give it now.
 * With no answer it waits.
 */
export const reviewFile = (conversation: ConversationId, path: string, whole: boolean, unsaved: boolean) =>
	invoke<FileDiff | null>("review_file", { conversation, path, whole, unsaved });

/** Brings the commits of the job into the branch checked out in the person's project: what came of it is a notice. */
export const merge = (conversation: ConversationId, commit: string, into: string) =>
	invoke<void>("merge", { conversation, commit, into });
