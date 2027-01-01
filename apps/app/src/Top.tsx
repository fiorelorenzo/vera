import type { Agent, AgentId, Listing, Space } from "@vera/client";
import { Dialog, Face, type FaceState, Icon, IconButton, plural, useWords, words } from "@vera/ui";
import { useState } from "react";
import { doing } from "./frame";
import { KEY } from "./keys";
import look from "./Top.module.css";

const all = words({
	it: {
		who: "Con chi",
		today: "Oggi",
		todayMore: "Richieste e lavori",
		choose: "Scegli l'agente",
		change: "cambia agente",
		asks: plural({ one: "{n} richiesta per te", other: "{n} richieste per te" }),
		working: "Al lavoro",
		ready: "Pronto",
		others: plural({ one: "Un altro agente attende", other: "{n} altri agenti attendono" }),
		personal: "Personale",
		newAgent: "Nuovo agente",
	},
	en: {
		who: "With whom",
		today: "Today",
		todayMore: "Requests and jobs",
		choose: "Choose the agent",
		change: "change agent",
		asks: plural({ one: "{n} request for you", other: "{n} requests for you" }),
		working: "Working",
		ready: "Ready",
		others: plural({ one: "Another agent is waiting", other: "{n} other agents are waiting" }),
		personal: "Personal",
		newAgent: "New agent",
	},
});

/** More than these do not fit in a row, and are chosen from the list as on a phone. */
const IN_A_ROW = 6;

/**
 * Where the person is, and the way to the rest: Today, then one place for each agent, then the way to a new one. Side by
 * side where there is room, one button that opens the list where there is not.
 */
export function Top({
	agents,
	list,
	current,
	onToday,
	onAgent,
	onNewAgent,
}: {
	agents: readonly Agent[];
	list: Listing;
	/** The agent in view, `today`, `new` while one is made, or nothing on a job that no agent works in and in settings. */
	current: AgentId | "today" | "new" | undefined;
	onToday(): void;
	onAgent(agent: AgentId): void;
	onNewAgent(): void;
}) {
	const say = useWords(all);
	const [open, setOpen] = useState(false);
	const states = agents.map((agent) => ({ agent, ...doing(list.conversations, agent) }));
	const face = (state: (typeof states)[number], here: boolean): FaceState =>
		state.asks && !here ? "waiting" : state.working ? "working" : "ready";
	const told = (state: (typeof states)[number]) =>
		state.asks ? say.asks(state.asks) : state.working ? say.working : say.ready;
	const shown = states.find((one) => one.agent.id === current);
	const others = states.filter((one) => one.asks && one.agent.id !== current).length;
	const choose = (to: () => void) => {
		setOpen(false);
		to();
	};
	const name = (space: Space) => (space.kind === "personal" ? say.personal : space.name);
	// The person's own agents, then those of each space.
	const groups = [
		{ key: "own", name: say.personal, states: states.filter((one) => !one.agent.space) },
		...list.spaces.map((space) => ({
			key: space.id,
			name: name(space),
			states: states.filter((one) => one.agent.space === space.id),
		})),
	].filter((group) => group.states.length > 0);
	return (
		<div className={look.top} data-many={agents.length > IN_A_ROW || undefined}>
			<ul className={look.row} aria-label={say.who}>
				<li>
					<button
						type="button"
						className={look.today}
						aria-current={current === "today" ? "page" : undefined}
						aria-keyshortcuts={`${KEY}+0`}
						onClick={onToday}
					>
						{say.today}
					</button>
				</li>
				{states.map((state, at) => (
					<li key={state.agent.id}>
						<button
							type="button"
							data-agent={state.agent.id}
							aria-current={current === state.agent.id ? "page" : undefined}
							aria-label={`${state.agent.name}, ${told(state)}`}
							aria-keyshortcuts={at < 9 ? `${KEY}+${at + 1}` : undefined}
							onClick={() => onAgent(state.agent.id)}
						>
							<Face look={state.agent.look} state={face(state, current === state.agent.id)} />
							<span>{state.agent.name}</span>
						</button>
					</li>
				))}
				<li>
					<IconButton
						icon="plus"
						label={say.newAgent}
						className={look.plus ?? ""}
						aria-current={current === "new" ? "page" : undefined}
						onClick={onNewAgent}
					/>
				</li>
			</ul>
			<button
				type="button"
				className={look.one}
				aria-haspopup="dialog"
				aria-label={[shown?.agent.name ?? say.today, say.change, others ? say.others(others) : ""]
					.filter(Boolean)
					.join(", ")}
				onClick={() => setOpen(true)}
			>
				{shown && <Face look={shown.agent.look} state={face(shown, true)} />}
				<span>{shown?.agent.name ?? say.today}</span>
				<Icon name="chevron" />
				{/* Drawn, not written: the name of the button says it in words. */}
				{others > 0 && <span className={look.count} data-count={others} aria-hidden="true" />}
			</button>
			<Dialog open={open} onClose={() => setOpen(false)} title={say.choose}>
				<ul className={look.sheet}>
					<li>
						<button
							type="button"
							aria-current={current === "today" ? "page" : undefined}
							onClick={() => choose(onToday)}
						>
							<span className={look.date} aria-hidden="true">
								{new Date().getDate()}
							</span>
							<span className={look.name}>
								{say.today}
								<small>{say.todayMore}</small>
							</span>
						</button>
					</li>
				</ul>
				{groups.map((group) => (
					<section key={group.key}>
						<h3 className={look.space}>{group.name}</h3>
						<ul className={look.sheet}>
							{group.states.map((state) => (
								<li key={state.agent.id}>
									<button
										type="button"
										aria-current={current === state.agent.id ? "page" : undefined}
										onClick={() => choose(() => onAgent(state.agent.id))}
									>
										<Face look={state.agent.look} state={face(state, false)} />
										<span className={look.name}>
											{state.agent.name}
											<small>{told(state)}</small>
										</span>
										{state.asks > 0 && (
											<span className={look.count} aria-hidden="true">
												{state.asks}
											</span>
										)}
									</button>
								</li>
							))}
						</ul>
					</section>
				))}
				<ul className={look.sheet}>
					<li>
						<button
							type="button"
							aria-current={current === "new" ? "page" : undefined}
							onClick={() => choose(onNewAgent)}
						>
							<span className={look.add} aria-hidden="true">
								<Icon name="plus" />
							</span>
							<span className={look.name}>{say.newAgent}</span>
						</button>
					</li>
				</ul>
			</Dialog>
		</div>
	);
}
