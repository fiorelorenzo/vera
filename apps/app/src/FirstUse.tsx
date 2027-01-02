import { type Agent, type Computer, modelAccounts } from "@vera/client";
import { IconButton, useWords, words } from "@vera/ui";
import { type ReactNode, useEffect, useState } from "react";
import look from "./FirstUse.module.css";
import { ThisComputer, type ThisComputerState } from "./ThisComputer";

const all = words({
	it: {
		models: "Modelli e account",
		modelsMore: "Collega il tuo piano di Claude o di ChatGPT.",
		modelsDo: "Apri Modelli e account",
		agent: "Il tuo primo agente",
		agentMore: "Vera è pronta: puoi cambiare nome e aspetto.",
		agentDo: "Nuovo agente",
	},
	en: {
		models: "Models and accounts",
		modelsMore: "Connect your Claude or ChatGPT plan.",
		modelsDo: "Open Models and accounts",
		agent: "Your first agent",
		agentMore: "Vera is ready: you can change the name and look.",
		agentDo: "New agent",
	},
});

/**
 * What is still missing before a first answer, for Today: this computer, which is a request of the person's yes, then a
 * model account and a first agent, each with what does it. Nothing once all is there.
 */
export function useFirstUse({
	computer,
	computers,
	agents,
	onModels,
	onNewAgent,
}: {
	computer: ThisComputerState;
	computers: readonly Computer[];
	agents: readonly Agent[];
	onModels(): void;
	onNewAgent(): void;
}): { requests: number; cards: ReactNode } {
	const say = useWords(all);
	/** Whether no account is connected. Unknown where the server connects none, or does not answer. */
	const [noAccount, setNoAccount] = useState(false);
	useEffect(() => {
		const read = () =>
			modelAccounts().then(
				(accounts) => setNoAccount(accounts.length === 0),
				() => {},
			);
		void read();
		// One connected a moment ago on another screen or device is seen on coming back.
		addEventListener("focus", read);
		return () => removeEventListener("focus", read);
	}, []);
	const joining = computer.now !== undefined && !(computer.now.is === "done" && computers.length > 0);
	const here = (computer.here === "not_connected" && computers.length === 0) || joining;
	/** Connecting waits for the person only before it starts, at its question and after it did not work. */
	const waits = [undefined, "asking", "failed", "refused"].includes(computer.now?.is);
	const step = (id: string, title: string, more: string, action: ReactNode) => (
		<section key={id} className={look.card} aria-label={title}>
			<div className={look.step}>
				<div className={look.text}>
					<h3>{title}</h3>
					<span>{more}</span>
				</div>
				{action}
			</div>
		</section>
	);
	return {
		requests: here && waits ? 1 : 0,
		cards: (here || noAccount || agents.length === 0) && (
			<>
				{here && <ThisComputer computer={computer} level={3} />}
				{noAccount &&
					step(
						"models",
						say.models,
						say.modelsMore,
						<IconButton icon="forward" label={say.modelsDo} onClick={() => onModels()} />,
					)}
				{agents.length === 0 &&
					step("agent", say.agent, say.agentMore, <IconButton icon="plus" label={say.agentDo} onClick={onNewAgent} />)}
			</>
		),
	};
}
