/* Whether the whole of something has been on the screen, and not only its end: a yes is to all of it. */
import { type RefObject, useEffect, useState } from "react";

type Span = [number, number];

/** The spans with one more, those that touch made one. */
function add(spans: readonly Span[], next: Span): Span[] {
	const all = [...spans, next].sort((a, b) => a[0] - b[0]);
	const merged: Span[] = [];
	for (const [from, to] of all) {
		const last = merged.at(-1);
		if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
		else merged.push([from, to]);
	}
	return merged;
}

/** What of a box can be seen: what is left of it inside the window and everything around it that cuts. */
function visiblePart(node: HTMLElement, box: DOMRect): Span {
	let top = Math.max(box.top, 0);
	let bottom = Math.min(box.bottom, innerHeight);
	for (let around = node.parentElement; around; around = around.parentElement) {
		const overflow = getComputedStyle(around).overflowY;
		if (overflow === "" || overflow === "visible") continue;
		const cut = around.getBoundingClientRect();
		top = Math.max(top, cut.top);
		bottom = Math.min(bottom, cut.bottom);
	}
	return [top - box.top, bottom - box.top];
}

/**
 * The text of `key` once every part of the box that shows it has been on the screen. The parts are gathered as the
 * person scrolls: one jumped over was not seen. A box that changes size is another one, and starts again.
 */
export function useSeenWhole(box: RefObject<HTMLElement | null>, key: string): string | undefined {
	const [seen, setSeen] = useState<string>();
	useEffect(() => {
		const node = box.current;
		if (!node || seen === key) return;
		let spans: Span[] = [];
		let size = "";
		let frame = 0;
		const look = () => {
			frame = 0;
			const here = node.getBoundingClientRect();
			const now = `${Math.round(here.width)}x${Math.round(here.height)}`;
			if (now !== size) {
				size = now;
				spans = [];
			}
			const [from, to] = visiblePart(node, here);
			if (here.height <= 0 || to <= from) return;
			spans = add(spans, [from, to]);
			const [first] = spans;
			if (first && first[0] <= 1 && first[1] >= here.height - 1) setSeen(key);
		};
		const soon = () => {
			frame ||= requestAnimationFrame(look);
		};
		document.addEventListener("scroll", soon, { capture: true, passive: true });
		addEventListener("resize", soon);
		const resized = typeof ResizeObserver === "function" ? new ResizeObserver(soon) : undefined;
		resized?.observe(node);
		// A part of the page that was not laid out comes on the screen without a scroll.
		const arrived = typeof IntersectionObserver === "function" ? new IntersectionObserver(soon) : undefined;
		arrived?.observe(node);
		soon();
		return () => {
			cancelAnimationFrame(frame);
			document.removeEventListener("scroll", soon, { capture: true });
			removeEventListener("resize", soon);
			resized?.disconnect();
			arrived?.disconnect();
		};
	}, [box, key, seen]);
	return seen;
}
