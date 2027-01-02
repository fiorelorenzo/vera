/* The one rhythm of a wait, whatever draws it. */
import { useEffect, useRef, useState } from "react";

/** A wait shorter than this shows nothing. */
export const AFTER_MS = 200;
/** What was shown stays at least this long, so that it does not flash. */
export const LEAST_MS = 500;
/** After this a wait says that it is taking long, and offers the way out. */
export const LONG_MS = 8000;

/** Since when a wait has been on the screen, kept by who has two that follow each other in the same place. */
export type Held = { since?: number | undefined };

/**
 * Whether a wait is to be shown: not at once, and once shown not for a moment only. While it says yes, what arrived
 * waits too.
 */
export function useWaiting(on: boolean, kept?: Held): boolean {
	const own = useRef<Held>({});
	const held = kept ?? own.current;
	const [shown, setShown] = useState(() => held.since !== undefined);
	useEffect(() => {
		if (on === shown) return;
		const wait = on ? AFTER_MS : (held.since ?? 0) + LEAST_MS - performance.now();
		const timer = window.setTimeout(
			() => {
				held.since = on ? performance.now() : undefined;
				setShown(on);
			},
			Math.max(0, wait),
		);
		return () => window.clearTimeout(timer);
	}, [on, shown, held]);
	return shown;
}

/** Whether something has lasted: `on` for `after` without a break. */
export function useLong(on: boolean, after = LONG_MS): boolean {
	const [long, setLong] = useState(false);
	useEffect(() => {
		if (!on) return;
		const timer = window.setTimeout(() => setLong(true), after);
		return () => {
			window.clearTimeout(timer);
			setLong(false);
		};
	}, [on, after]);
	return on && long;
}
