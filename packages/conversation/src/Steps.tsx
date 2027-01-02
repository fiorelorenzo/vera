import type { Detail, Work } from "@vera/client";
import { Button, Dots, Icon, useWords, words } from "@vera/ui";
import { memo, useContext, useState } from "react";
import { Call } from "./Call";
import { StatusContext, useLive } from "./context";
import { sentence, toolWords } from "./tools";
import look from "./Work.module.css";

const all = words({
	it: {
		running: "In corso",
		waiting: "Aspetta il tuo sì",
		theirs: "Aspetta il sì di chi ha avviato il lavoro",
		halted: "Fermo a metà",
		unknown: "Senza un esito",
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
		waiting: "Waiting for your yes",
		theirs: "Waiting for a yes of who gave the work",
		halted: "Stopped halfway",
		unknown: "No result yet",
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

type State = "running" | "waiting" | "halted" | "unknown" | "done" | "failed";

const ICONS = {
	waiting: "lock",
	halted: "stop",
	unknown: "chevron",
	done: "check",
	failed: "warning",
} as const;

/** What stands before a step: the mark of a wait while it runs. */
const Sign = ({ state }: { state: State }) => (state === "running" ? <Dots /> : <Icon name={ICONS[state]} />);

/** A step with no result runs only while something runs and nothing of it waits for the person. */
function useStateOf() {
	const status = useContext(StatusContext);
	return (step: Step): State =>
		step.result
			? step.result.ok
				? "done"
				: "failed"
			: status.waiting.has(step.step)
				? "waiting"
				: status.running === undefined
					? "unknown"
					: status.running
						? "running"
						: "halted";
}

/** What a state is called: a yes is asked of who gave the work, and of nobody else. */
function useNameOf() {
	const say = useWords(all);
	const { yours } = useLive();
	return (state: State) => (state === "waiting" && !yours ? say.theirs : say[state]);
}

/** One step, which opens to its input and result. */
const One = memo(function One({ step }: { step: Step }) {
	const say = useWords(all);
	const tools = useWords(toolWords);
	const live = useLive();
	const [open, setOpen] = useState(false);
	const [detail, setDetail] = useState<Detail>();
	const [noLine, setNoLine] = useState(false);
	const [opening, setOpening] = useState(false);
	const state = useStateOf()(step);
	const name = useNameOf();
	const more = step.more || !!step.result?.more;
	const show = () => {
		setNoLine(false);
		setOpening(true);
		live.actions
			.openStep(step.step)
			.then(
				(found) => (found ? setDetail(found) : setNoLine(true)),
				() => setNoLine(true),
			)
			.finally(() => setOpening(false));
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
				<Sign state={state} />
				<span>{sentence(tools, step.tool, step.intent, state === "done")}</span>
				<span className="unseen">{name(state)}</span>
			</button>
			{open && (
				<div className={look.detail}>
					<p>{say.input}</p>
					<Call input={detail?.input ?? step.input} />
					<p>{say.output}</p>
					<pre>{detail?.output ?? (step.result ? step.result.output || say.empty : name(state))}</pre>
					{more && !detail && (
						<Button busy={opening} onClick={show}>
							{say.whole}
						</Button>
					)}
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
	const stateOf = useStateOf();
	const nameOf = useNameOf();
	let failures = 0;
	let lastFailed: Step | undefined;
	let unfinished: Step | undefined;
	for (const step of steps) {
		if (failed(step)) {
			failures++;
			lastFailed = step;
		} else if (!step.result) unfinished = step;
	}
	const only = steps.length === 1 ? (steps[0] as Step) : undefined;
	const named = unfinished ?? lastFailed ?? only;
	const state = named && stateOf(named);
	return (
		<div className={look.steps} data-failed={failures > 0 || undefined}>
			<button type="button" className={look.fold} aria-expanded={open} onClick={() => setOpen(!open)}>
				{unfinished ? <Sign state={stateOf(unfinished)} /> : <Icon name={failures ? "warning" : "check"} />}
				<span>
					{!only && <strong>{tools.steps(steps.length)}</strong>}
					{!only && failures > 0 && <strong className={look.bad}>{`, ${tools.failed(failures)}`}</strong>}
					{named && (
						<span className={failed(named) ? look.bad : undefined}>
							{only ? "" : ". "}
							{state && state !== "done" && state !== "unknown" ? `${nameOf(state)}: ` : ""}
							{sentence(tools, named.tool, named.intent, state === "done")}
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
