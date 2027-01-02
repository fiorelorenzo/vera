import {
	type ComponentProps,
	type CSSProperties,
	type MouseEvent,
	type PointerEvent,
	type ReactNode,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import look from "./Button.module.css";
import { Dots } from "./Dots";
import { Icon, type IconName } from "./Icon";
import { useWords, words } from "./language";
import { isOutside, isVirtualClick, isVirtualPointer } from "./pointer";
import { useTip } from "./Tip";
import { useWaiting } from "./waits";

const all = words({
	it: { hold: "Tieni premuto per confermare", again: "Premi di nuovo per confermare" },
	en: { hold: "Hold to confirm", again: "Press again to confirm" },
});

/** In the place of the words, which keep their room and their name: nothing around the button moves. */
const held = (waiting: boolean, children: ReactNode) =>
	waiting ? (
		<>
			<span className={look.under}>{children}</span>
			<Dots className={look.over} />
		</>
	) : (
		children
	);

/** Main: the one thing a surface is for. Second: another way. Quiet: leaving it alone. Danger: a yes that takes away. */
export type ButtonKind = "main" | "second" | "quiet" | "danger";

type Acting = ComponentProps<"button"> & {
	/** What it does is going on: it stays where it is, with the focus, and another press is ignored. */
	busy?: boolean | undefined;
};

/** What a busy button says to the browser and does with a press, whatever else it is. */
const whileBusy = ({ busy, onClick }: Acting) =>
	busy
		? {
				"aria-busy": true,
				"aria-disabled": true,
				// Also keeps a form from being sent again.
				onClick: (event: MouseEvent) => event.preventDefault(),
			}
		: { onClick };

export function Button({
	kind = "second",
	className = "",
	busy,
	onClick,
	tip,
	children,
	...button
}: Acting & {
	kind?: ButtonKind;
	/** The whole of what it does, where its one word leaves something out. */
	tip?: string | undefined;
}) {
	const shown = useTip(tip ?? "", !tip || !!button.disabled);
	const waiting = useWaiting(!!busy);
	return (
		<>
			<button
				type="button"
				{...button}
				{...whileBusy({ busy, onClick })}
				{...shown.handlers(button)}
				className={`${look.button} ${look[kind]} ${className}`}
				data-busy={waiting || undefined}
			>
				{held(waiting, children)}
			</button>
			{shown.node}
		</>
	);
}

/** A button that is only a drawing, so it says its name, to a screen reader and in a popover to whoever looks. */
export function IconButton({
	icon,
	label,
	className = "",
	busy,
	onClick,
	tip = true,
	...button
}: Omit<Acting, "children" | "aria-label"> & {
	icon: IconName;
	label: string;
	/** What the popover says when it is more than the name, as a shortcut. False where holding does something of its own. */
	tip?: string | boolean;
}) {
	const shown = useTip(typeof tip === "string" ? tip : label, tip === false || !!button.disabled);
	const waiting = useWaiting(!!busy);
	return (
		<>
			<button
				type="button"
				{...button}
				{...whileBusy({ busy, onClick })}
				{...shown.handlers(button)}
				aria-label={label}
				className={`${look.icon} ${className}`}
				data-busy={waiting || undefined}
			>
				{waiting ? <Dots /> : <Icon name={icon} />}
			</button>
			{shown.node}
		</>
	);
}

/** How long a payment is held before it happens. */
export const HOLD_MS = 850;

/**
 * For what spends money or cannot be undone: a tap does nothing, holding does it. A finger, a mouse, Space and Enter
 * can hold, and sliding away, scrolling or leaving lets go. A screen reader activates a button without holding it, so
 * there it takes two activations, with what will happen said in between.
 */
export function HeldButton({
	onConfirm,
	summary,
	busy = false,
	disabled = false,
	className = "",
	children,
	...button
}: Omit<Acting, "onClick" | "type"> & {
	onConfirm(): void;
	/** What happens and how much, as it is spoken: "84,20 € to Northern Power". */
	summary: string;
}) {
	const say = useWords(all);
	const hint = useId();
	const [holding, setHolding] = useState(false);
	/** When a screen reader activated it once, waiting for the second time. */
	const [armed, setArmed] = useState<number>();
	const timer = useRef<number>(undefined);
	/** The pointer that just went down is a screen reader's. */
	const spoken = useRef(false);
	const off = disabled || busy;
	const waiting = useWaiting(busy);

	const release = () => {
		clearTimeout(timer.current);
		timer.current = undefined;
		setHolding(false);
	};
	const press = () => {
		if (off || timer.current !== undefined) return;
		setHolding(true);
		// What was on the screen when the press began is what gets confirmed.
		timer.current = window.setTimeout(() => {
			release();
			onConfirm();
		}, HOLD_MS);
	};
	// A confirmation counts only for what was there when it began: a new amount, or a payment already going, starts over.
	// biome-ignore lint/correctness/useExhaustiveDependencies: they are when to run, not what is read
	useEffect(() => {
		release();
		setArmed(undefined);
	}, [summary, off]);
	useEffect(() => () => clearTimeout(timer.current), []);

	return (
		<>
			<button
				type="button"
				{...button}
				// How to use it, and then what the screen says about this one.
				aria-describedby={button["aria-describedby"] ? `${hint} ${button["aria-describedby"]}` : hint}
				aria-busy={busy || undefined}
				aria-disabled={busy || undefined}
				className={`${look.button} ${look.main} ${look.held} ${className}`}
				style={{ ...button.style, "--hold": `${HOLD_MS}ms` } as CSSProperties}
				disabled={disabled}
				data-busy={waiting || undefined}
				data-held=""
				data-holding={holding || undefined}
				onPointerDown={(event: PointerEvent<HTMLButtonElement>) => {
					if (event.button !== 0) return;
					spoken.current = isVirtualPointer(event.nativeEvent);
					if (spoken.current) return;
					event.currentTarget.setPointerCapture?.(event.pointerId);
					press();
				}}
				onPointerMove={(event) => {
					// The finger stays the button's wherever it goes, so leaving has to be seen here.
					if (timer.current !== undefined && isOutside(event)) release();
				}}
				onPointerUp={release}
				// Also what a scroll that starts here does.
				onPointerCancel={release}
				onKeyDown={(event) => {
					if (event.key !== "Enter" && event.key !== " ") return;
					// Otherwise the key clicks the button, which is what a screen reader does.
					event.preventDefault();
					if (!event.repeat) press();
				}}
				onKeyUp={(event) => {
					if (event.key !== "Enter" && event.key !== " ") return;
					event.preventDefault();
					release();
				}}
				onBlur={() => {
					release();
					setArmed(undefined);
				}}
				onContextMenu={(event) => event.preventDefault()}
				onClick={(event) => {
					event.preventDefault();
					const bySpeech = spoken.current || isVirtualClick(event.nativeEvent);
					spoken.current = false;
					if (!bySpeech || off) return;
					if (armed === undefined) setArmed(Date.now());
					// Sooner than this it is the same activation heard twice, and nothing has been said yet.
					else if (Date.now() - armed >= HOLD_MS) {
						setArmed(undefined);
						onConfirm();
					}
				}}
			>
				{held(waiting, children)}
			</button>
			<span id={hint} className="unseen">
				{say.hold}
			</span>
			<span role="status" className="unseen">
				{armed === undefined ? "" : `${say.again}: ${summary}`}
			</span>
		</>
	);
}
