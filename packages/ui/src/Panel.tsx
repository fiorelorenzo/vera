import { type ReactNode, useId } from "react";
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
	children,
}: {
	title: string;
	about?: ReactNode;
	/** Buttons of the header, like making it larger. */
	actions?: ReactNode;
	foot?: ReactNode;
	children: ReactNode;
}) {
	const id = useId();
	return (
		<section className={look.panel} aria-labelledby={id}>
			<header className={look.head}>
				<h3 id={id}>{title}</h3>
				<span>{about}</span>
				{actions}
			</header>
			<div className={look.body}>{children}</div>
			{foot && <footer className={look.foot}>{foot}</footer>}
		</section>
	);
}

/** What a panel becomes once it is done. Undo is there only where it is true: a payment has none. */
export function Folded({ children, onUndo }: { children: ReactNode; onUndo?: (() => void) | undefined }) {
	const say = useWords(all);
	return (
		<div className={look.folded}>
			<p role="status">
				<Icon name="check" />
				{children}
			</p>
			{onUndo && (
				<button type="button" onClick={onUndo}>
					{say.undo}
				</button>
			)}
		</div>
	);
}
