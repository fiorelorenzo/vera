import { type ComponentProps, type CSSProperties, type ReactNode, useEffect, useId, useRef, useState } from "react";
import look from "./Button.module.css";
import { Icon, type IconName } from "./Icon";
import { useWords, words } from "./language";

const all = words({
	it: { hold: "Tieni premuto per confermare", again: "Premi di nuovo per confermare" },
	en: { hold: "Hold to confirm", again: "Press again to confirm" },
});

/** Main: the one thing a surface is for. Second: another way. Quiet: leaving it alone. */
export type ButtonKind = "main" | "second" | "quiet";

export function Button({
	kind = "second",
	className = "",
	...button
}: ComponentProps<"button"> & { kind?: ButtonKind }) {
	return <button type="button" {...button} className={`${look.button} ${look[kind]} ${className}`} />;
}

/** A button that is only a drawing, so it says its name. */
export function IconButton({
	icon,
	label,
	className = "",
	...button
}: Omit<ComponentProps<"button">, "children" | "aria-label"> & { icon: IconName; label: string }) {
	return (
		<button type="button" {...button} aria-label={label} className={`${look.icon} ${className}`}>
			<Icon name={icon} />
		</button>
	);
}

/** How long a payment is held before it happens. */
export const HOLD_MS = 850;

/**
 * For what spends money or cannot be undone: a tap does nothing, holding does it. A finger, a mouse, Space and Enter
 * can hold. A screen reader activates a button without holding it, so there it asks to be activated twice.
 */
export function HeldButton({
	onConfirm,
	children,
	disabled = false,
}: {
	onConfirm(): void;
	children: ReactNode;
	disabled?: boolean;
}) {
	const say = useWords(all);
	const hint = useId();
	const [holding, setHolding] = useState(false);
	const [armed, setArmed] = useState(false);
	const timer = useRef<number>(undefined);

	const release = () => {
		clearTimeout(timer.current);
		timer.current = undefined;
		setHolding(false);
	};
	const press = () => {
		if (timer.current !== undefined) return;
		setHolding(true);
		// What was on the screen when the press began is what gets confirmed.
		timer.current = window.setTimeout(() => {
			release();
			onConfirm();
		}, HOLD_MS);
	};
	useEffect(() => () => clearTimeout(timer.current), []);
	useEffect(() => {
		if (!disabled) return;
		clearTimeout(timer.current);
		timer.current = undefined;
		setHolding(false);
		setArmed(false);
	}, [disabled]);

	return (
		<>
			<button
				type="button"
				className={`${look.button} ${look.main} ${look.held}`}
				style={{ "--hold": `${HOLD_MS}ms` } as CSSProperties}
				disabled={disabled}
				data-held=""
				data-holding={holding || undefined}
				aria-describedby={hint}
				onPointerDown={(event) => {
					if (event.button !== 0) return;
					event.currentTarget.setPointerCapture?.(event.pointerId);
					press();
				}}
				onPointerUp={release}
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
					setArmed(false);
				}}
				onContextMenu={(event) => event.preventDefault()}
				onClick={(event) => {
					// A click that no pointer made: a screen reader.
					if (event.detail !== 0) return;
					setArmed(!armed);
					if (armed) onConfirm();
				}}
			>
				{children}
			</button>
			<span id={hint} className="unseen">
				{say.hold}
			</span>
			<span role="status" className="unseen">
				{armed ? say.again : ""}
			</span>
		</>
	);
}
