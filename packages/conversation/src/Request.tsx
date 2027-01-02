import type { Ask, Closed, RequestId } from "@vera/client";
import { Icon, useFormats, useWords, words } from "@vera/ui";
import { useEffect, useRef } from "react";
import { Call } from "./Call";
import { FolderCard } from "./FolderCard";
import { focused } from "./focus";
import { PermissionCard } from "./Permission";
import { visible } from "./parts";
import { QuestionCard } from "./Question";
import look from "./Request.module.css";

const all = words({
	it: {
		allow: "Consentito",
		deny: "Rifiutato",
		answered: "Risposta inviata",
		dismissed: "Lasciata senza risposta",
		withdrawn: "Richiesta ritirata: non serve più",
		unknown: "Richiesta chiusa",
		from: "da",
		call: "La chiamata",
		question: "Domanda",
		there: (folder: string) => `Lavora in ${folder}`,
		without: (folder: string) => `Senza la cartella ${folder}`,
		newer: "L'agente aspetta una risposta che questa versione di Vera non sa mostrare. Aggiorna l'app.",
	},
	en: {
		allow: "Allowed",
		deny: "Refused",
		answered: "Answer sent",
		dismissed: "Left without an answer",
		withdrawn: "Request withdrawn: no longer needed",
		unknown: "Request closed",
		from: "from",
		call: "The call",
		question: "Question",
		there: (folder: string) => `Working in ${folder}`,
		without: (folder: string) => `Without the folder ${folder}`,
		newer: "The agent is waiting for an answer that this version of Vera cannot show. Update the app.",
	},
});

/** A request as the agent made it: waiting, as a card; closed, as a line that says how, from where and when. */
export function Request({
	request,
	ask,
	closed,
	tool,
}: {
	request: RequestId;
	ask: Ask;
	closed: Closed | null;
	tool: string | undefined;
}) {
	const say = useWords(all);
	const format = useFormats();
	const summary = useRef<HTMLElement>(null);
	useEffect(() => {
		if (!closed || focused.request !== request) return;
		focused.request = undefined;
		// Only where the card left it: a person who has gone elsewhere stays there.
		if (!document.activeElement || document.activeElement === document.body) summary.current?.focus();
	}, [closed, request]);
	if (!closed) {
		if (ask.kind === "permission") return <PermissionCard request={request} ask={ask} tool={tool} />;
		if (ask.kind === "question") return <QuestionCard request={request} questions={ask.questions} />;
		if (ask.kind === "folder") return <FolderCard request={request} ask={ask} />;
		return <p className={look.closed}>{say.newer}</p>;
	}
	const how = closed.how;
	const word =
		how.kind === "chosen"
			? say.there(visible(how.folder))
			: how.kind === "decided" && ask.kind === "folder"
				? say[how.decision === "deny" ? "without" : "there"](visible(ask.name))
				: how.kind === "decided"
					? say[how.decision]
					: how.kind === "answered"
						? say.answered
						: how.kind === "dismissed"
							? say.dismissed
							: how.kind === "withdrawn"
								? say.withdrawn
								: say.unknown;
	const yes = how.kind === "answered" || how.kind === "chosen" || (how.kind === "decided" && how.decision !== "deny");
	const where = closed.by ? `${say.from} ${closed.by.device}, ${format.time(closed.at)}` : format.time(closed.at);
	return (
		<details className={look.done} data-request={request}>
			<summary ref={summary}>
				<Icon name={yes ? "check" : "close"} />
				<span>
					{word} <small>{where}</small>
				</span>
			</summary>
			{ask.kind === "permission" && (ask.input ? <Call input={ask.input} /> : <p>{ask.call}</p>)}
			{ask.kind === "question" &&
				ask.questions.map((query) => {
					const reply = how.kind === "answered" ? how.answers.find((one) => one.id === query.id) : undefined;
					return (
						<p key={query.id}>
							{query.text}
							{reply && <strong> {[...reply.chosen, reply.other].filter(Boolean).join(", ")}</strong>}
						</p>
					);
				})}
		</details>
	);
}
