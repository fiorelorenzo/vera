/** A subscription to the core: a channel it writes on until the page stops it. */
import { Channel, invoke } from "@tauri-apps/api/core";
import type { Problem } from "./generated/Problem";

/** Ends a subscription. */
export type Stop = () => void;
/** Called instead of the listener when the core cannot do what was asked. */
export type Failed = (problem: Problem) => void;

export function watch<T>(command: string, args: Record<string, unknown>, on: (value: T) => void, failed: Failed): Stop {
	let stopped = false;
	const to = new Channel<T>();
	to.onmessage = (value) => {
		if (!stopped) on(value);
	};
	const id = invoke<number>(command, { ...args, to });
	id.catch((problem: Problem) => {
		if (!stopped) failed(problem);
	});
	return () => {
		stopped = true;
		// The core may still be answering: it is told as soon as it has.
		id.then(
			(watch) => invoke("unwatch", { id: watch }),
			() => {},
		);
	};
}
