import type { Detail, Work } from "@vera/client";
import { Button, Icon, useWords, words } from "@vera/ui";
import { memo, useState } from "react";
import { Call } from "./Call";
import { useLive } from "./context";
import { sentence, toolWords } from "./tools";
import look from "./Work.module.css";

const all = words({
	it: {
		running: "In corso",
		failed: "Non riuscito",
		done: "Completato",
		input: "Richiesta",
		output: "Risultato",
		empty: "Nessun risultato.",
		whole: "Mostra tutto",
		noLine: "Per vedere il resto serve la connessione.",
		earlier: "Mostra i precedenti",
	},
	en: {
		running: "Running",
		failed: "Failed",
		done: "Done",
		input: "Input",
		output: "Result",
		empty: "No result.",
		whole: "Show all",
		noLine: "To see the rest a connection is needed.",
		earlier: "Show earlier ones",
	},
});

export type Step = Extract<Work, { did: "step" }>;

/** The most steps an opened fold draws at once: ten thousand in the page would stop a phone. */
const PAGE = 100;

const failed = (step: Step) => step.result?.ok === false;

/** One step, which opens to its input and result. */
const One = memo(function One({ step }: { step: Step }) {
	const say = useWords(all);
	const tools = useWords(toolWords);
	const live = useLive();
	const [open, setOpen] = useState(false);
	const [detail, setDetail] = useState<Detail>();
	const [noLine, setNoLine] = useState(false);
	const state = !step.result ? "running" : step.result.ok ? "done" : "failed";
	const more = step.more || !!step.result?.more;
	const show = () => {
		setNoLine(false);
		live.actions.openStep(step.step).then(
			(found) => (found ? setDetail(found) : setNoLine(true)),
			() => setNoLine(true),
		);
	};
	return (
		<li>
			<button
				type="button"
				className={look.step}
				data-state={state}
				aria-expanded={open}
				onClick={() => setOpen(!open)}
			>
				<Icon name={state === "running" ? "busy" : state === "done" ? "check" : "warning"} />
				<span>{sentence(tools, step.tool, step.intent)}</span>
				<span className="unseen">{say[state]}</span>
			</button>
			{open && (
				<div className={look.detail}>
					<p>{say.input}</p>
					<Call input={detail?.input ?? step.input} />
					<p>{say.output}</p>
					<pre>{detail?.output ?? (step.result ? step.result.output || say.empty : say.running)}</pre>
					{more && !detail && <Button onClick={show}>{say.whole}</Button>}
					{noLine && <p role="status">{say.noLine}</p>}
				</div>
			)}
		</li>
	);
});

/**
 * Steps in a row: what is over folds into one line that opens, and a failure is seen without opening it. What runs now
 * is said by the line.
 */
export function Steps({ steps }: { steps: readonly Step[] }) {
	const say = useWords(all);
	const tools = useWords(toolWords);
	const [open, setOpen] = useState(false);
	const [shown, setShown] = useState(PAGE);
	let failures = 0;
	let lastFailed: Step | undefined;
	let running: Step | undefined;
	for (const step of steps) {
		if (failed(step)) {
			failures++;
			lastFailed = step;
		} else if (!step.result) running = step;
	}
	const only = steps.length === 1 ? (steps[0] as Step) : undefined;
	const named = running ?? lastFailed ?? only;
	return (
		<div className={look.steps} data-failed={failures > 0 || undefined}>
			<button type="button" className={look.fold} aria-expanded={open} onClick={() => setOpen(!open)}>
				<Icon name={running ? "busy" : failures ? "warning" : "check"} />
				<span>
					{!only && <strong>{tools.steps(steps.length)}</strong>}
					{!only && failures > 0 && <strong className={look.bad}>{`, ${tools.failed(failures)}`}</strong>}
					{named && (
						<span className={failed(named) ? look.bad : undefined}>
							{only ? "" : ". "}
							{failed(named) ? `${say.failed}: ` : named === running ? `${say.running}: ` : ""}
							{sentence(tools, named.tool, named.intent)}
						</span>
					)}
				</span>
				<Icon name="chevron" />
			</button>
			{open && (
				<>
					{steps.length > shown && (
						<Button kind="quiet" onClick={() => setShown(shown + 5 * PAGE)}>
							{say.earlier}
						</Button>
					)}
					<ol>
						{steps.slice(-shown).map((step) => (
							<One key={step.step} step={step} />
						))}
					</ol>
				</>
			)}
		</div>
	);
}
