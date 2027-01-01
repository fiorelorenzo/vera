/* What the screens read from the work and from what stands beside it. */
import type { MessageId, RequestId, Work, WorkState } from "@vera/client";
import type { FaceState } from "@vera/ui";
import type { Mark } from "./Messages";
import { visible } from "./parts";

/** Where each message of the person stands with the agent. */
export function marksOf(state: WorkState): Map<MessageId, Mark> {
	const marks = new Map<MessageId, Mark>();
	for (const id of state.aside) marks.set(id, "aside");
	for (const id of state.never_read) marks.set(id, "unread");
	for (const one of state.pending) marks.set(one.message, one.held ? "held" : one.later ? "queued" : "pending");
	return marks;
}

/** What of the person's is on its way to the server. */
export function onWay(state: WorkState) {
	const requests = new Set<RequestId>();
	const messages = new Set<MessageId>();
	const running = new Set<string>();
	let stop = false;
	for (const send of state.sending) {
		if (send.do === "decide" || send.do === "answer" || send.do === "dismiss") requests.add(send.request);
		else if (send.do === "send_now" || send.do === "take_back") messages.add(send.message);
		else if (send.do === "stop_running") running.add(send.running);
		else if (send.do === "stop") stop = true;
	}
	return { requests, messages, running, stop };
}

/** Whether a request still waits for the person. */
export const asking = (work: readonly Work[]) =>
	work.findLast((one) => one.did === "request" && !one.closed) as Extract<Work, { did: "request" }> | undefined;

/** What each helper was asked, by its name: the first line of its assignment, from the step that started it. */
export function tasksOf(work: readonly Work[]): Map<string, string> {
	const tasks = new Map<string, string>();
	for (const one of work) {
		if (one.did !== "step" || one.tool !== "task") continue;
		let input: { tasks?: unknown };
		try {
			input = JSON.parse(one.input);
		} catch {
			// Shortened: those helpers are just helpers.
			continue;
		}
		for (const given of Array.isArray(input.tasks) ? input.tasks : [input]) {
			const { name, task } = given as { name?: unknown; task?: unknown };
			if (typeof name === "string" && typeof task === "string")
				tasks.set(name, visible(task.trim().split("\n", 1)[0] ?? ""));
		}
	}
	return tasks;
}

/** The state of the face, from the real state of the work. */
export function faceOf(work: readonly Work[], state: WorkState): FaceState {
	if (asking(work)) return "waiting";
	if (state.now?.working) return "working";
	if (state.now?.computer && !state.now.computer.on) return "asleep";
	const last = work.findLast((one) => one.did === "turn");
	if (last?.did !== "turn" || state.pending.some((one) => !one.held)) return "ready";
	return last.ending === "done" ? "done" : "stopped";
}
