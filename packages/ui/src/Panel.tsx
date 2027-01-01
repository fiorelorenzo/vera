import { type ReactNode, useEffect, useId, useRef } from "react";
import { Icon } from "./Icon";
import { useWords, words } from "./language";
import look from "./Panel.module.css";

const all = words({ it: { undo: "Annulla" }, en: { undo: "Undo" } });

/**
 * A mini app: the thing itself, corrected in place, and one button that says what will happen. In its foot the way to
 * leave it goes first and the main button last.
 */
export function Panel({
	title,
	about,
	actions,
	foot,
	namedBy,
	stacked = false,
	children,
}: {
	title: string;
	about?: ReactNode;
	/** Buttons of the header, like making it larger. */
	actions?: ReactNode;
	foot?: ReactNode;
	/** What else says which panel this is, when several can have the same title. */
	namedBy?: string | undefined;
	/** On a narrow screen each button takes the whole width, the main one on top, for a thumb. */
	stacked?: boolean;
	children: ReactNode;
}) {
	const id = useId();
	return (
		<section className={look.panel} aria-labelledby={namedBy ? `${id} ${namedBy}` : id}>
			<header className={look.head}>
				<div className={look.title}>
					<h3 id={id}>{title}</h3>
					<span>{about}</span>
				</div>
				{actions}
			</header>
			<div className={look.body}>{children}</div>
			{foot && (
				<footer className={look.foot} data-stacked={stacked || undefined}>
					{foot}
				</footer>
			)}
		</section>
	);
}

/** What a panel becomes once it is done. Undo is there only where it is true: a payment has none. */
export function Folded({
	children,
	onUndo,
	busy = false,
	takeFocus = false,
}: {
	children: ReactNode;
	onUndo?: (() => void) | undefined;
	/** It is being undone. */
	busy?: boolean;
	/** The person just did it: the focus, which was on the button that is gone, comes here and the line is read. */
	takeFocus?: boolean;
}) {
	const say = useWords(all);
	const line = useRef<HTMLParagraphElement>(null);
	useEffect(() => {
		if (takeFocus) line.current?.focus();
	}, [takeFocus]);
	return (
		<div className={look.folded}>
			<p ref={line} tabIndex={-1}>
				<Icon name="check" />
				{children}
			</p>
			{onUndo && (
				<button
					type="button"
					aria-busy={busy || undefined}
					aria-disabled={busy || undefined}
					onClick={busy ? undefined : onUndo}
				>
					{say.undo}
				</button>
			)}
		</div>
	);
}
