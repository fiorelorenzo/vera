import type { Agent, ConversationId, Work } from "@vera/client";
import { sentence, toolWords, useStill } from "@vera/conversation";
import { Button, Panel, useFormats, useWords, words } from "@vera/ui";
import { useRef, useState } from "react";
import look from "./Failed.module.css";

const all = words({
	it: {
		title: "Lavoro non riuscito",
		worked: "Riuscito",
		failed: "Non riuscito",
		open: "Non finito",
		safe: "Se premi Riprova, l'agente ci prova di nuovo: prima controlla cosa è già fatto e non lo rifà. Messaggi e file restano come sono.",
		retry: "Riprova",
		message: "Riprova. Controlla prima cosa è già stato fatto e non rifarlo.",
		early: "La scheda si era appena mossa: premi di nuovo.",
	},
	en: {
		title: "The job did not succeed",
		worked: "Worked",
		failed: "Failed",
		open: "Not finished",
		safe: "If you press Try again, the agent has another go: it first checks what is done and does not redo it. Messages and files stay as they are.",
		retry: "Try again",
		message: "Try again. First check what has already been done and do not redo it.",
		early: "The card had just moved: press again.",
	},
});

/** How many of the last things tried are listed. The rest is above, in the conversation. */
const LAST = 3;

type Step = Extract<Work, { did: "step" }>;

/** What was tried in the turn that failed: its last steps. */
function tried(work: readonly Work[]): Step[] {
	const end = work.findLastIndex((one) => one.did === "turn");
	const start = work.findLastIndex((one, at) => one.did === "turn" && at < end);
	return work
		.slice(start + 1, end)
		.filter((one): one is Step => one.did === "step")
		.slice(-LAST);
}

/** A job that failed: what was tried, what is safe, and the one way to go on. The reason is said by the turn above. */
export function Failed({
	conversation,
	agent,
	work,
	onRetry,
}: {
	conversation: ConversationId;
	agent: Agent | undefined;
	work: readonly Work[];
	/** Sends the words that ask for another try. */
	onRetry(text: string): Promise<unknown>;
}) {
	const say = useWords(all);
	const tools = useWords(toolWords);
	const format = useFormats();
	const [asking, setAsking] = useState(false);
	const steps = tried(work);
	// As on the cards that ask: a press counts only on what has been still under the finger.
	const card = useRef<HTMLDivElement>(null);
	const still = useStill(card);
	return (
		// The yes is the colour of the agent, as on its other cards.
		<div data-colour={agent?.look.colour} ref={card} onPointerDownCapture={still.onPointerDownCapture}>
			<Panel
				title={say.title}
				namedBy={conversation}
				foot={
					<Button
						kind="main"
						busy={asking}
						onClick={(event) => {
							if (!still.accepts(event)) return;
							setAsking(true);
							onRetry(say.message).catch(() => setAsking(false));
						}}
					>
						{say.retry}
					</Button>
				}
			>
				{steps.length > 0 && (
					<ul className={look.tried}>
						{steps.map((step) => (
							<li key={step.step}>
								<span>{format.time(step.at)}</span>
								<strong>{sentence(tools, step.tool, step.intent, true)}</strong>
								<small>{step.result ? say[step.result.ok ? "worked" : "failed"] : say.open}</small>
							</li>
						))}
					</ul>
				)}
				<p className={look.safe}>{say.safe}</p>
				<p className={look.early} role="status">
					{still.early ? say.early : ""}
				</p>
			</Panel>
		</div>
	);
}
