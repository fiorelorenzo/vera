import { type ReactNode, useId } from "react";
import { Button, IconButton } from "./Button";
import { Icon, type IconName } from "./Icon";
import look from "./Status.module.css";

/**
 * Something that holds for a while, with what can be done about it. `bar` is the whole app, like no connection;
 * `warning` and `danger` belong where they are shown. Stopped work says why, since when and what can be done.
 * It is not announced by itself, or a list of stopped work would be read all at once: a screen calls `announce` for
 * what has just happened.
 */
export function Notice({
	tone,
	title,
	children,
	action,
	icon = tone === "bar" ? "offline" : "warning",
}: {
	tone: "bar" | "warning" | "danger";
	/** When the drawing of the tone would say something else, as for a connection that is back. */
	icon?: IconName;
	title?: string;
	children: ReactNode;
	/** With a drawing, such as a cross that puts it away, the label is the button's name and not written. */
	action?: { label: string; onAct(): void; busy?: boolean; icon?: IconName } | undefined;
}) {
	return (
		<div className={look.notice} data-tone={tone}>
			<Icon name={icon} />
			<p>
				{title && <strong>{title} </strong>}
				{children}
			</p>
			{action?.icon ? (
				<IconButton icon={action.icon} label={action.label} busy={action.busy} onClick={action.onAct} />
			) : (
				action && (
					<Button busy={action.busy} onClick={action.onAct}>
						{action.label}
					</Button>
				)
			)}
		</div>
	);
}

/** How far a piece of work has gone. */
export function Progress({ label, value, max = 100 }: { label: string; value: number; max?: number }) {
	return <progress className={look.progress} aria-label={label} value={value} max={max} />;
}

/** A place with nothing in it says what that means and what to do; with `failed`, what went wrong. */
export function EmptyState({
	art,
	title,
	children,
	actions,
	failed = false,
}: {
	art?: ReactNode;
	title: string;
	children?: ReactNode;
	actions?: ReactNode;
	failed?: boolean;
}) {
	const id = useId();
	return (
		<section className={look.empty} data-failed={failed || undefined} aria-labelledby={id}>
			{art}
			<h2 id={id}>{title}</h2>
			{children && <p>{children}</p>}
			{actions && <div>{actions}</div>}
		</section>
	);
}
