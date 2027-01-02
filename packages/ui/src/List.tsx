import type { ReactNode } from "react";
import { Dots } from "./Dots";
import look from "./List.module.css";

export function List({ label, children }: { label: string; children: ReactNode }) {
	return (
		// biome-ignore lint/a11y/noRedundantRoles: Safari forgets that a list without bullets is a list
		<ul role="list" className={look.list} aria-label={label}>
			{children}
		</ul>
	);
}

/** One thing of a list: what it is, a line about it, and who or what it belongs to on the sides. */
export function Row({
	leading,
	title,
	detail,
	tone,
	trailing,
	current,
	onOpen,
	children,
	below,
	id,
	meta,
	waiting = false,
}: {
	/** Under the whole row, with buttons and fields of its own: what is asked about it. */
	below?: ReactNode;
	leading?: ReactNode;
	title: string;
	detail?: string;
	/** Of the row, so that a screen can find it again, to give it the focus. */
	id?: string;
	/** A short fact beside the title, like when. Part of what opens the row. */
	meta?: string;
	/** What the line says is still going on. */
	waiting?: boolean;
	/** `waiting` for the person, or `stopped` and saying why. */
	tone?: "waiting" | "stopped";
	/** Beside the row and not inside what opens it, so it can be a button of its own. */
	trailing?: ReactNode;
	/** It is the one shown beside the list. */
	current?: boolean;
	/** Without it the row is only read. */
	onOpen?: () => void;
	/** Under the line, like its progress: nothing that can be pressed. */
	children?: ReactNode;
}) {
	const inside = (
		<>
			{leading}
			<span className={look.text}>
				<span className={look.head}>
					<span className={look.title}>{title}</span>
					{meta && <span className={look.meta}>{meta}</span>}
				</span>
				{detail && (
					<span className={look.detail} data-tone={tone}>
						{detail}
						{waiting && (
							<>
								{" "}
								<Dots />
							</>
						)}
					</span>
				)}
				{children}
			</span>
		</>
	);
	return (
		<li id={id} className={look.row} data-current={current || undefined}>
			{onOpen ? (
				<button type="button" className={look.main} aria-current={current || undefined} onClick={onOpen}>
					{inside}
				</button>
			) : (
				<div className={look.main}>{inside}</div>
			)}
			{trailing && <div className={look.trailing}>{trailing}</div>}
			{below && <div className={look.below}>{below}</div>}
		</li>
	);
}
