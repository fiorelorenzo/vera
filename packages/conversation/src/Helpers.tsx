import type { Work } from "@vera/client";
import { Button, Face, type FaceState, plural, useWords, words } from "@vera/ui";
import { useLive } from "./context";
import { sentence, toolWords } from "./tools";
import look from "./Work.module.css";

const all = words({
	it: {
		helpers: "Aiutanti",
		helper: "Aiutante",
		working: "Al lavoro",
		done: "Completato",
		failed: "Non riuscito",
		stopped: "Fermato",
		used: plural({ one: "{n} passaggio", other: "{n} passaggi" }),
		stop: "Ferma",
		stopping: "Fermo in corso…",
	},
	en: {
		helpers: "Helpers",
		helper: "Helper",
		working: "Working",
		done: "Done",
		failed: "Failed",
		stopped: "Stopped",
		used: plural({ one: "{n} step", other: "{n} steps" }),
		stop: "Stop",
		stopping: "Stopping…",
	},
});

export type Helper = Extract<Work, { did: "helper" }>;

const FACE: Record<Helper["state"], FaceState> = {
	working: "working",
	done: "done",
	failed: "stopped",
	stopped: "stopped",
};

/** The helpers of the agent, with their progress and the last thing done. */
export function Helpers({ helpers }: { helpers: readonly Helper[] }) {
	const say = useWords(all);
	const tools = useWords(toolWords);
	const live = useLive();
	return (
		<ul className={look.helpers} aria-label={say.helpers}>
			{helpers.map((helper) => {
				const now = live.helpers.find((one) => one.helper === helper.helper);
				const running = live.behind.find((one) => one.id === helper.helper);
				const task = live.tasks.get(helper.helper);
				// The kind that says nothing of its own is just a helper.
				const name =
					helper.about?.trim() ||
					(task ? helper.helper : helper.kind === "task" ? say.helper : `${say.helper} ${helper.kind}`);
				return (
					<li key={helper.helper} data-state={helper.state}>
						<Face look={live.look} state={FACE[helper.state]} />
						<span>
							<strong>{name}</strong>
							{task && <small>{task}</small>}
							<small>
								{say[helper.state]}
								{now && `. ${say.used(now.steps)}`}
								{now?.doing && `. ${sentence(tools, now.doing, null)}`}
							</small>
						</span>
						{live.yours && helper.state === "working" && running && (
							<Button
								aria-label={`${say.stop}: ${name}`}
								busy={live.stopping.has(running.id)}
								onClick={() => live.actions.stopRunning(running.id).catch(() => {})}
							>
								{say.stop}
							</Button>
						)}
					</li>
				);
			})}
		</ul>
	);
}
