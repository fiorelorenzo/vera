import type { Work } from "@vera/client";
import { memo, type ReactNode } from "react";
import { Attached } from "./Attached";
import { type Helper, Helpers } from "./Helpers";
import { ModeLine } from "./Mode";
import { ChangedLine, NoticeLine, RunsLater, StopLine, TurnLine, Unknown } from "./Notes";
import { OfferLine } from "./Offer";
import { Request } from "./Request";
import { type Step, Steps } from "./Steps";
import look from "./Work.module.css";

type Judged = Extract<Work, { did: "judged" }>;

/** The tool a title of the computer names, as in "Allow tool: bash" or just "bash". */
export const named = (call: string) => /^(?:Allow tool: )?([\w.-]+)/.exec(call)?.[1];

/** Draws one thing that is neither a step nor a helper, which are drawn together with their neighbours. */
function one(
	work: Exclude<Work, Step | Helper | Judged>,
	tools: ReadonlyMap<string, string>,
	limited: boolean,
): ReactNode {
	switch (work.did) {
		case "request": {
			const step = work.ask.kind === "permission" ? work.ask.step : null;
			const tool = step === null ? undefined : tools.get(step);
			return (
				<Request
					key={work.n}
					request={work.request}
					ask={work.ask}
					closed={work.closed}
					// Without its step the title of the computer names the tool, as for a call that reaches outside.
					tool={tool ?? (work.ask.kind === "permission" ? named(work.ask.call) : undefined)}
				/>
			);
		}
		case "offer":
			return <OfferLine key={work.n} work={work} />;
		case "stop":
			return <StopLine key={work.n} work={work} />;
		case "mode":
			return <ModeLine key={work.n} mode={work.mode} />;
		case "turn":
			return <TurnLine key={work.n} work={work} stopped={limited} />;
		case "notice":
			return <NoticeLine key={work.n} notice={work.notice} />;
		case "runs_later":
			return <RunsLater key={work.n} work={work} />;
		case "changed":
			return <ChangedLine key={work.n} work={work} />;
		case "gave":
			return <Attached key={work.n} files={work.files} />;
		case "unknown":
			return <Unknown key={work.n} />;
		default:
			work satisfies never;
			return <Unknown key={(work as Work).n} />;
	}
}

function draw(items: readonly Work[]): ReactNode[] {
	const drawn: ReactNode[] = [];
	const tools = new Map<string, string>();
	// A limit said since the last turn ended: why that turn fails.
	let limited = false;
	let steps: Step[] = [];
	let helpers: Helper[] = [];
	const flush = () => {
		const [first] = steps;
		if (first) drawn.push(<Steps key={first.n} steps={steps} />);
		const [helper] = helpers;
		if (helper) drawn.push(<Helpers key={helper.n} helpers={helpers} />);
		steps = [];
		helpers = [];
	};
	for (const work of items) {
		// A question is its card: the step that asks it says the same twice, unless it failed. What was decided is in
		// its own list, one tap away from the mode.
		if ((work.did === "step" && work.tool === "ask" && work.result?.ok !== false) || work.did === "judged") continue;
		if (work.did === "step") {
			if (helpers.length) flush();
			tools.set(work.step, work.tool);
			steps.push(work);
		} else if (work.did === "helper") {
			if (steps.length) flush();
			helpers.push(work);
		} else {
			flush();
			drawn.push(one(work, tools, limited));
			if (work.did === "turn") limited = false;
			else if (work.did === "notice" && work.notice.notice === "account") {
				limited ||= work.notice.fault.is === "limited";
			}
		}
	}
	flush();
	return drawn;
}

export const same = <T,>(a: readonly T[] | undefined, b: readonly T[] | undefined): boolean =>
	a === b || (!!a && !!b && a.length === b.length && a.every((one, at) => one === b[at]));

/** What an agent did after one message, in order. */
export const Segment = memo(
	function Segment({ items }: { items: readonly Work[] }) {
		return <div className={look.segment}>{draw(items)}</div>;
	},
	(a, b) => same(a.items, b.items),
);

/** The things of the work by the message each comes after. Those before the first one are under `null`. */
export function segments(work: readonly Work[]): Map<string | null, Work[]> {
	const by = new Map<string | null, Work[]>();
	let key: string | null = null;
	let list: Work[] | undefined;
	for (const one of work) {
		if (!list || one.after !== key) {
			key = one.after;
			list = by.get(key) ?? [];
			by.set(key, list);
		}
		list.push(one);
	}
	return by;
}
