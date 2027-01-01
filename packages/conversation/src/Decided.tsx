import type { Work } from "@vera/client";
import { Dialog, Icon, useWords, words } from "@vera/ui";
import { useState } from "react";
import { MODE_ICONS, useGrounds } from "./Mode";
import look from "./Mode.module.css";
import { visible } from "./parts";

const all = words({
	it: { title: "Cosa ha deciso", asked: "Ha chiesto a te", passed: "Lasciata passare" },
	en: { title: "What it decided", asked: "Asked you", passed: "Let through" },
});

/** Every call auto and yolo decided in a conversation, the newest first: what, and why in a line. */
export function Decided({ open, onClose, work }: { open: boolean; onClose(): void; work: readonly Work[] }) {
	const say = useWords(all);
	const grounds = useGrounds();
	// The one read whole: a line holds the start of a long command.
	const [whole, setWhole] = useState<number>();
	return (
		<Dialog open={open} onClose={onClose} title={say.title}>
			<ul className={look.decided}>
				{work
					.flatMap((one) => (one.did === "judged" ? [one] : []))
					.reverse()
					.map((one) => (
						<li key={one.n} data-asked={one.asked || undefined}>
							<span className={look.art} data-mode={one.grounds.by === "yolo" ? "yolo" : "auto"}>
								<Icon name={one.asked ? "hand" : MODE_ICONS[one.grounds.by === "yolo" ? "yolo" : "auto"]} />
							</span>
							<button
								type="button"
								aria-expanded={whole === one.n}
								onClick={() => setWhole(whole === one.n ? undefined : one.n)}
							>
								<code>{visible(one.input)}</code>
								<small>
									<span className="unseen">{`${one.asked ? say.asked : say.passed}: `}</span>
									{`${one.tool} · ${visible(grounds(one.grounds))}`}
								</small>
							</button>
						</li>
					))}
			</ul>
		</Dialog>
	);
}
