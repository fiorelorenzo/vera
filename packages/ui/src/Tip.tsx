import {
	type ButtonHTMLAttributes,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { isVirtualPointer } from "./pointer";
import look from "./Tip.module.css";

/** How long a mouse rests on a button before its name shows. */
export const TIP_MS = 500;
/** How long a finger holds it for the name to show, and for the press to do nothing. */
export const TIP_HOLD_MS = 500;
/** How long it stays after the finger lifts, to be read. */
export const TIP_LINGERS_MS = 1500;
/** How far a finger may move and still be holding: further is a scroll. */
const SLOP = 10;

/** Above the button where there is room, else under it, never off the window. */
function place(at: Element, node: HTMLElement) {
	const button = at.getBoundingClientRect();
	const above = button.top - node.offsetHeight;
	const middle = button.left + (button.width - node.offsetWidth) / 2;
	const most = document.documentElement.clientWidth - node.offsetWidth;
	node.style.top = `${above >= 0 ? above : button.bottom}px`;
	node.style.left = `${Math.max(0, Math.min(middle, most))}px`;
}

/** Takes away the one on show: there is one at a time on the page. */
let hideShown: (() => void) | undefined;

/**
 * Whether the focus is moving because the person pressed Tab. A focus that a screen gives, as a dialog to its close
 * button or back to whatever opened it, is not one they went looking at, and would take the first Escape for itself.
 */
let tabbed = false;
if (typeof document !== "undefined") {
	document.addEventListener("keydown", (event) => (tabbed = event.key === "Tab"), true);
	document.addEventListener("pointerdown", () => (tabbed = false), true);
}

type Handlers = ButtonHTMLAttributes<HTMLButtonElement>;

/** Runs what the button needs for its name, then what its owner asked of the same event. */
const both =
	<E,>(ours: (event: E) => void, theirs: ((event: E) => void) | undefined) =>
	(event: E) => {
		ours(event);
		theirs?.(event);
	};

/**
 * The name of a button that is only a drawing, shown to whoever looks at the screen: when a mouse rests on it, at once
 * when Tab reaches it, and on a long press of a finger, which then does not act. It never covers the button, stays inside
 * the window, can be pointed at itself, and Escape takes it away. The button's accessible name is already the same, so
 * it is not read again.
 */
export function useTip(name: string, off: boolean) {
	const [at, setAt] = useState<Element>();
	const tip = useRef<HTMLSpanElement>(null);
	const timer = useRef<number>(undefined);
	/** Where a finger went down and holds. */
	const finger = useRef<{ x: number; y: number }>(undefined);
	/** A long press showed the name: the click that follows does nothing. */
	const held = useRef(false);

	const hide = useCallback(() => {
		clearTimeout(timer.current);
		setAt(undefined);
	}, []);
	const show = (button: Element, after: number) => {
		clearTimeout(timer.current);
		timer.current = window.setTimeout(() => {
			// A menu it opened is on show in its place.
			if (button.getAttribute("aria-expanded") !== "true") setAt(button);
		}, after);
	};
	useEffect(() => () => clearTimeout(timer.current), []);

	useEffect(() => {
		if (!at) return;
		hideShown?.();
		hideShown = hide;
		const key = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			// Only the name goes: what is behind it, like a dialog, stays.
			event.preventDefault();
			event.stopPropagation();
			hide();
		};
		const away = (event: Event) => {
			const target = event.target as Node;
			if (!at.contains(target) && !tip.current?.contains(target)) hide();
		};
		// A button reached with the keyboard is scrolled into view after its name shows: the name goes with it.
		const moved = () => tip.current && place(at, tip.current);
		addEventListener("keydown", key, true);
		addEventListener("pointerdown", away, true);
		addEventListener("scroll", moved, true);
		return () => {
			removeEventListener("keydown", key, true);
			removeEventListener("pointerdown", away, true);
			removeEventListener("scroll", moved, true);
			if (hideShown === hide) hideShown = undefined;
		};
	}, [at, hide]);

	// Placed before it is painted.
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new name is a new width, so it is placed again
	useLayoutEffect(() => {
		const node = tip.current;
		if (!at || !node) return;
		// In front of everything, a dialog included, where the browser has such a layer.
		node.showPopover?.();
		place(at, node);
	}, [at, name]);

	/** A mouse that goes to neither the button nor its name takes the name away. */
	const leaves = (button: Element, to: EventTarget | null) =>
		!button.contains(to as Node) && !tip.current?.contains(to as Node);

	const handlers = (own: Handlers): Handlers => {
		if (off) return {};
		return {
			onPointerOut: both((event) => {
				// A finger leaves when it lifts, and the name stays to be read.
				if (event.pointerType === "mouse" && leaves(event.currentTarget, event.relatedTarget)) hide();
			}, own.onPointerOut),
			onPointerDown: both((event) => {
				held.current = false;
				if (event.pointerType === "mouse" || isVirtualPointer(event.nativeEvent)) return hide();
				finger.current = { x: event.clientX, y: event.clientY };
				const button = event.currentTarget;
				clearTimeout(timer.current);
				timer.current = window.setTimeout(() => {
					held.current = true;
					setAt(button);
				}, TIP_HOLD_MS);
			}, own.onPointerDown),
			onPointerMove: both((event) => {
				// A mouse that moves on it, and rests: not a button that came under a mouse that was not moving, whose name
				// would cover what stands over it.
				if (event.pointerType === "mouse" && !isVirtualPointer(event.nativeEvent))
					return show(event.currentTarget, TIP_MS);
				const from = finger.current;
				if (!from || Math.hypot(event.clientX - from.x, event.clientY - from.y) <= SLOP) return;
				finger.current = undefined;
				if (!held.current) clearTimeout(timer.current);
			}, own.onPointerMove),
			onPointerUp: both(() => {
				if (!finger.current) return;
				finger.current = undefined;
				clearTimeout(timer.current);
				if (held.current) timer.current = window.setTimeout(hide, TIP_LINGERS_MS);
			}, own.onPointerUp),
			onPointerCancel: both(() => {
				finger.current = undefined;
				hide();
			}, own.onPointerCancel),
			onContextMenu: both((event) => {
				// What a long press also asks of the system.
				if (finger.current || held.current) event.preventDefault();
			}, own.onContextMenu),
			onFocus: both((event) => {
				if (tabbed && event.currentTarget.matches(":focus-visible")) setAt(event.currentTarget);
			}, own.onFocus),
			onBlur: both(hide, own.onBlur),
			onClickCapture: both((event) => {
				if (!held.current) return hide();
				held.current = false;
				event.preventDefault();
				event.stopPropagation();
			}, own.onClickCapture),
		};
	};

	const node: ReactNode = at && !off && (
		<span
			ref={tip}
			popover="manual"
			className={look.tip}
			aria-hidden="true"
			onPointerOut={(event) => {
				if (leaves(at, event.relatedTarget)) hide();
			}}
		>
			<span>{name}</span>
		</span>
	);
	return { handlers, node };
}
