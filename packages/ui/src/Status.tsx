import { type ReactNode, useId } from "react";
import { Button } from "./Button";
import { Icon } from "./Icon";
import look from "./Status.module.css";

/**
 * Something that holds for a while, with what can be done about it. `bar` is the whole app, like no connection;
 * `warning` and `danger` belong where they are shown. Stopped work says why, since when and what can be done.
 */
export function Notice({
	tone,
	title,
	children,
	action,
}: {
	tone: "bar" | "warning" | "danger";
	title?: string;
	children: ReactNode;
	action?: { label: string; onAct(): void } | undefined;
}) {
	return (
		<div className={look.notice} data-tone={tone} role={tone === "danger" ? "alert" : "status"}>
			<Icon name={tone === "bar" ? "offline" : "warning"} />
			<p>
				{title && <strong>{title} </strong>}
				{children}
			</p>
			{action && <Button onClick={action.onAct}>{action.label}</Button>}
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
			{children && <p role={failed ? "alert" : undefined}>{children}</p>}
			{actions && <div>{actions}</div>}
		</section>
	);
}
