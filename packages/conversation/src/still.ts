/* A press counts only on what has been still under the finger: a card that has just come, gone up or changed place
   may be where another one was a moment ago. */
import { type MouseEvent, type RefObject, useCallback, useEffect, useRef } from "react";

/** How long a card stays where it is before a press on it is the person's aim. */
export const STILL_MS = 500;

export function useStill(card: RefObject<HTMLElement | null>) {
	const place = useRef({ at: "", since: 0 });
	/** Whether the press going on began on a card that had been still. */
	const aimed = useRef(false);
	const look = useCallback(() => {
		const node = card.current;
		if (!node) return false;
		const box = node.getBoundingClientRect();
		const at = [box.left, box.top, box.width, box.height].map(Math.round).join();
		if (at !== place.current.at) place.current = { at, since: performance.now() };
		return performance.now() - place.current.since >= STILL_MS;
	}, [card]);
	useEffect(() => {
		let frame = requestAnimationFrame(function watch() {
			look();
			frame = requestAnimationFrame(watch);
		});
		return () => cancelAnimationFrame(frame);
	}, [look]);
	return {
		onPointerDownCapture: useCallback(() => {
			aimed.current = look();
		}, [look]),
		/** A key or a screen reader does not aim by place: their press is taken as it is. */
		accepts: useCallback((event: MouseEvent) => event.detail === 0 || (aimed.current && look()), [look]),
	};
}
