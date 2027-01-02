/** The computers a device let in before it was sent away: asked about one by one, wherever it was sent away from. */
import { giveUp, removeComputer, type Unfinished } from "@vera/client";
import { announce, Button, useWords, words } from "@vera/ui";
import { useEffect } from "react";
import look from "./Devices.module.css";

const all = words({
	it: {
		title: "Rimuovere anche il computer?",
		from: "Era stato fatto entrare dal dispositivo scollegato:",
		more: "Se non è tuo o non lo riconosci, rimuovilo: non potrà più lavorare per te.",
		keep: "Tienilo",
		remove: "Rimuovilo",
		removed: "Computer rimosso.",
	},
	en: {
		title: "Remove the computer too?",
		from: "It was let in from the device you signed out:",
		more: "If it is not yours or you do not know it, remove it: it will not work for you any more.",
		keep: "Keep it",
		remove: "Remove it",
		removed: "Computer removed.",
	},
});

export function ComputerQuestion({ pending }: { pending: readonly Unfinished[] }) {
	const say = useWords(all);
	const decide = pending.find((p) => p.todo.what === "decide" && !p.running && !p.failed);
	const question = decide?.todo.what === "decide" ? decide.todo : undefined;
	const named = question?.name;
	// Said once for each computer, not at every look at what is pending.
	useEffect(() => {
		if (named !== undefined) announce(`${say.title} ${named}`);
	}, [named, say]);
	if (!question) return null;
	return (
		<section key={question.computer} className={look.question} aria-labelledby="decide">
			<h3 id="decide">{say.title}</h3>
			<p>{say.from}</p>
			<p className={look.name}>{question.name}</p>
			<p>{say.more}</p>
			<div className={look.choice}>
				<Button onClick={(event) => event.detail < 2 && void giveUp(question)}>{say.keep}</Button>
				<Button
					kind="main"
					onClick={(event) =>
						event.detail < 2 &&
						void removeComputer(question.computer, question.name).then((done) => done && announce(say.removed))
					}
				>
					{say.remove}
				</Button>
			</div>
		</section>
	);
}
