import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Button } from "./Button";
import { Icon } from "./Icon";
import look from "./Inline.module.css";

/* What opens where the person is, in place of a panel over the page: a fold, and a piece of a row that asks something. */

/**
 * Something opened in a row. The element inside marked `data-autofocus` has the focus when it appears, Escape leaves it
 * without leaving the page, and the focus goes back to what opened it.
 */
export function Inline({
	label,
	onLeave,
	className = "",
	children,
}: {
	/** What a screen reader calls it. */
	label: string;
	onLeave?: (() => void) | undefined;
	className?: string;
	children: ReactNode;
}) {
	const node = useRef<HTMLFieldSetElement>(null);
	// Read while it is drawn: by the time it is on the page what was pressed may be hidden, and have lost the focus.
	const [before] = useState(() => document.activeElement as HTMLElement | null);
	useEffect(() => {
		const inside = node.current;
		inside?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
		return () => {
			// Only when the focus was in it, or went nowhere: whoever has moved on is not pulled back.
			const now = document.activeElement;
			if (!now || now === document.body || inside?.contains(now)) before?.focus();
		};
	}, [before]);
	return (
		<fieldset
			ref={node}
			data-inline
			className={`${look.inline} ${className}`}
			onKeyDown={(event) => {
				if (event.key !== "Escape" || !onLeave || event.defaultPrevented) return;
				event.preventDefault();
				onLeave();
			}}
		>
			<legend className="unseen">{label}</legend>
			{children}
		</fieldset>
	);
}

/** A yes or no asked in the row of what it is about. The focus starts on the no. */
export function Confirm({
	question,
	children,
	yes,
	no,
	busy,
	onYes,
	onNo,
}: {
	question: string;
	/** What else happens with a yes. */
	children?: ReactNode;
	/** The verb of what is done. */
	yes: string;
	no: string;
	busy?: boolean | undefined;
	onYes(): void;
	onNo(): void;
}) {
	return (
		<Inline label={question} onLeave={busy ? undefined : onNo} className={look.confirm ?? ""}>
			<p aria-hidden="true">{question}</p>
			{children}
			<div className={look.acts}>
				<Button kind="danger" busy={busy} onClick={onYes}>
					{yes}
				</Button>
				<Button kind="quiet" data-autofocus disabled={busy} onClick={onNo}>
					{no}
				</Button>
			</div>
		</Inline>
	);
}

/** A card whose head opens more under it. */
export function Fold({
	lead,
	title,
	detail,
	end,
	open,
	onToggle,
	always,
	children,
}: {
	lead?: ReactNode;
	title: string;
	detail?: ReactNode;
	/** A short word on the right, before the arrow. */
	end?: ReactNode;
	open: boolean;
	onToggle(): void;
	/** Under the head, open or not. */
	always?: ReactNode;
	children?: ReactNode;
}) {
	const id = useId();
	return (
		<div className={look.fold}>
			<button
				type="button"
				className={look.head}
				aria-expanded={open}
				aria-controls={open ? id : undefined}
				onClick={onToggle}
			>
				{lead}
				<span className={look.words}>
					<b>{title}</b>
					{/* A space between the two, or they are read as one word. */}
					{detail && <small> {detail}</small>}
				</span>
				{end && <span className={look.end}> {end}</span>}
				<span className={look.arrow} data-open={open || undefined}>
					<Icon name="chevron" />
				</span>
			</button>
			{always}
			{open && (
				<div id={id} className={look.more}>
					{children}
				</div>
			)}
		</div>
	);
}
