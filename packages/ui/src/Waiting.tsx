import { useEffect } from "react";
import { announce } from "./announce";
import { Button } from "./Button";
import { Dots } from "./Dots";
import { useWords, words } from "./language";
import look from "./Waiting.module.css";
import { useLong } from "./waits";

const all = words({
	it: { long: "Sta impiegando più del solito." },
	en: { long: "It is taking longer than usual." },
});

/** What a wait that goes on too long says, and the way out of it. */
export type Long = {
	after?: number | undefined;
	words?: string | undefined;
	action?: { label: string; onAct(): void } | undefined;
};

/** The words for having waited too long, once it is so, also to who does not see the screen. */
function useLate(long: Long | false): string | undefined {
	const say = useWords(all);
	const late = useLong(!!long, long ? long.after : undefined);
	const said = late && long ? (long.words ?? say.long) : undefined;
	useEffect(() => {
		if (said) announce(said, true);
	}, [said]);
	return said;
}

/** A wait said in a line: what is being done, in words that are true, beside the mark. */
export function Waiting({
	children,
	long = {},
	className = "",
}: {
	children: string;
	/** False where the words already say how long it can be, as with no connection. */
	long?: Long | false;
	className?: string;
}) {
	const late = useLate(long);
	const action = long ? long.action : undefined;
	// Said when it comes up and when its words change: a line that appears already written is not read by itself.
	useEffect(() => announce(children, true), [children]);
	return (
		<div className={`${look.line} ${className}`}>
			{/* The mark follows its words, as everywhere it does not stand in the place of an icon. */}
			<p>
				{children} <Dots />
				{late && <span className={look.more}>{late}</span>}
			</p>
			{late && action && <Button onClick={action.onAct}>{action.label}</Button>}
		</div>
	);
}

/* The parts of each shape, in the order they are drawn; how they lie is the style's. */
const SHAPES = {
	/** The rows of a list. */
	rows: ["face title text", "face title text", "face title text"],
	/** A conversation: what the person wrote, and what came back. */
	messages: ["mine", "face title text text", "mine", "face title text"],
	/** A card that asks something. */
	card: ["title text text button"],
	/** A few facts. */
	lines: ["title text", "title text", "title text"],
	/** The app itself. */
	page: ["pill pill pill", "face title text", "face title text", "face title text"],
};

/**
 * The soft shape of what is about to come, where what comes is content. `label` says it to who does not see the screen.
 * It takes about the room of what it stands for, so that nothing jumps when that arrives.
 */
export function Skeleton({ of, label, long = {} }: { of: keyof typeof SHAPES; label: string; long?: Long }) {
	const late = useLate(long);
	// The shapes are for the eyes: who does not see them is told what is waited for.
	useEffect(() => announce(label, true), [label]);
	return (
		<div className={look.coming} aria-busy="true">
			<span className="unseen">{label}</span>
			<div className={look.shapes} data-of={of} data-wait="" aria-hidden="true">
				{SHAPES[of].map((parts, row) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: a drawing, which never changes
					<span key={row} data-row={parts === "mine" ? "mine" : undefined}>
						{parts.split(" ").map((part, at) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: a drawing, which never changes
							<i key={at} data-part={part} />
						))}
					</span>
				))}
			</div>
			{late && (
				<div className={look.late}>
					<p>{late}</p>
					{long.action && <Button onClick={long.action.onAct}>{long.action.label}</Button>}
				</div>
			)}
		</div>
	);
}
