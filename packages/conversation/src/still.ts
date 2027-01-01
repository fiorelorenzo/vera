/* A press counts only on what has been still under the finger: a card that has just come, gone up or changed place
   may be where another one was a moment ago. */
import { type MouseEvent, type RefObject, useCallback, useEffect, useRef, useState } from "react";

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
	// Looked at every frame only while it is on the screen: nobody presses what is not.
	useEffect(() => {
		let frame = 0;
		const watch = () => {
			look();
			frame = requestAnimationFrame(watch);
		};
		const stop = () => {
			cancelAnimationFrame(frame);
			frame = 0;
			// Out of sight it may have gone anywhere: when it is back it has only just come, also to the same place.
			place.current = { at: "", since: 0 };
		};
		if (typeof IntersectionObserver !== "function" || !card.current) {
			watch();
			return stop;
		}
		const shown = new IntersectionObserver((entries) => {
			stop();
			if (entries.at(-1)?.isIntersecting) watch();
		});
		shown.observe(card.current);
		return () => {
			shown.disconnect();
			stop();
		};
	}, [card, look]);
	/** A press was let go because the card had just moved: said, so that it is not taken for a dead button. */
	const [early, setEarly] = useState(false);
	useEffect(() => {
		if (!early) return;
		const timer = window.setTimeout(() => setEarly(false), 3000);
		return () => window.clearTimeout(timer);
	}, [early]);
	return {
		onPointerDownCapture: useCallback(() => {
			aimed.current = look();
		}, [look]),
		/** A key or a screen reader does not aim by place: their press is taken as it is. */
		accepts: useCallback(
			(event: MouseEvent) => {
				const taken = event.detail === 0 || (aimed.current && look());
				setEarly(!taken);
				return taken;
			},
			[look],
		),
		early,
	};
}
