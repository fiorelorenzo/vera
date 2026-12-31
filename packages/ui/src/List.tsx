import type { ReactNode } from "react";
import look from "./List.module.css";

export function List({ label, children }: { label: string; children: ReactNode }) {
	return (
		<ul className={look.list} aria-label={label}>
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
}: {
	leading?: ReactNode;
	title: string;
	detail?: string;
	/** `waiting` for the person, or `stopped` and saying why. */
	tone?: "waiting" | "stopped";
	trailing?: ReactNode;
	/** It is the one shown beside the list. */
	current?: boolean;
	/** Without it the row is only read. */
	onOpen?: () => void;
	/** Under the line, like its progress. */
	children?: ReactNode;
}) {
	const inside = (
		<>
			{leading}
			<span className={look.text}>
				<span className={look.title}>{title}</span>
				{detail && (
					<span className={look.detail} data-tone={tone}>
						{detail}
					</span>
				)}
				{children}
			</span>
			{trailing}
		</>
	);
	return (
		<li>
			{onOpen ? (
				<button type="button" className={look.row} aria-current={current || undefined} onClick={onOpen}>
					{inside}
				</button>
			) : (
				<div className={look.row}>{inside}</div>
			)}
		</li>
	);
}
