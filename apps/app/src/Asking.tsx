import type { JoinAsking } from "@vera/client";
import { Button, Notice, useFormats, useWords, words } from "@vera/ui";
import { type ReactNode, useEffect, useRef } from "react";
import look from "./Join.module.css";

const all = words({
	it: {
		asks: "chiede di collegarsi",
		system: "Sistema",
		seen: "Visto dal server",
		from: "Da",
		at: "Quando",
		open: "Su questo computer manca la protezione: Vera chiederà conferma ogni volta, prima di ogni comando e modifica.",
	},
	en: {
		asks: "asks to be let in",
		system: "System",
		seen: "Seen by the server",
		from: "From",
		at: "When",
		open: "This computer lacks the protection: Vera will ask each time, before every command and change.",
	},
});

/** A computer that asks to be let in, for the person to say yes or no to. */
export function Asking({
	asking,
	children,
	yes,
	no,
	busy,
	onYes,
	onNo,
	level,
}: {
	asking: JoinAsking;
	/** What the person has to know before saying yes. */
	children: ReactNode;
	yes: string;
	no: string;
	/** Which of the two was pressed and is going on. */
	busy: "yes" | "no" | undefined;
	onYes(): void;
	onNo(): void;
	/** Of the heading that names the computer, one under the card's. */
	level: 3 | 4;
}) {
	const say = useWords(all);
	const format = useFormats();
	const heading = useRef<HTMLHeadingElement>(null);
	const Heading = `h${level}` as const;
	useEffect(() => heading.current?.focus(), []);
	return (
		<div className={look.asking}>
			<Heading ref={heading} tabIndex={-1}>
				<strong>{asking.name}</strong> {say.asks}
			</Heading>
			{asking.system && (
				<dl>
					<dt>{say.system}</dt>
					<dd>{asking.system}</dd>
				</dl>
			)}
			<p className={look.seen}>{say.seen}</p>
			<dl>
				<dt>{say.from}</dt>
				<dd>{asking.address}</dd>
				<dt>{say.at}</dt>
				<dd>{format.dateTime(asking.asked_at)}</dd>
			</dl>
			{asking.missing && <Notice tone="warning">{say.open}</Notice>}
			<p>{children}</p>
			<div className={look.choice}>
				<Button busy={busy === "no"} disabled={busy === "yes"} onClick={onNo}>
					{no}
				</Button>
				<Button kind="main" busy={busy === "yes"} disabled={busy === "no"} onClick={onYes}>
					{yes}
				</Button>
			</div>
		</div>
	);
}
