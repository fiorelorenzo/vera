import { type Agent, type Computer, modelAccounts } from "@vera/client";
import { Button, Icon, useWords, words } from "@vera/ui";
import { useEffect, useState } from "react";
import look from "./Start.module.css";
import { ThisComputer, type ThisComputerState } from "./ThisComputer";

const all = words({
	it: {
		models: "Modelli e account",
		modelsMore: "Collega il tuo piano di Claude o di ChatGPT.",
		modelsDo: "Apri",
		agent: "Il tuo primo agente",
		agentMore: "Scegli il nome e l'aspetto.",
		agentDo: "Crea",
	},
	en: {
		models: "Models and accounts",
		modelsMore: "Connect your Claude or ChatGPT plan.",
		modelsDo: "Open",
		agent: "Your first agent",
		agentMore: "Choose its name and look.",
		agentDo: "Create",
	},
});

/** What is still missing before a first answer, each with what does it. Nothing once all is there. */
export function Start({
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
}) {
	const say = useWords(all);
	/** Whether no account is connected. Unknown where the server connects none, or does not answer. */
	const [noAccount, setNoAccount] = useState(false);
	useEffect(() => {
		modelAccounts().then(
			(accounts) => setNoAccount(accounts.length === 0),
			() => {},
		);
	}, []);
	const joining = computer.now !== undefined && !(computer.now.is === "done" && computers.length > 0);
	const noComputer = computer.here === "not_connected" && computers.length === 0;
	const steps = [
		noAccount && { id: "models", title: say.models, more: say.modelsMore, action: say.modelsDo, act: onModels },
		agents.length === 0 && {
			id: "agent",
			title: say.agent,
			more: say.agentMore,
			action: say.agentDo,
			act: onNewAgent,
		},
	].filter((step) => !!step);
	return (
		<>
			{(noComputer || joining) && <ThisComputer computer={computer} level={2} />}
			{steps.map((step) => (
				<section key={step.id} className={look.card} aria-label={step.title}>
					<div className={look.step}>
						<Icon name={step.id === "models" ? "key" : "plus"} />
						<div className={look.text}>
							<h2>{step.title}</h2>
							<span>{step.more}</span>
						</div>
						<Button onClick={step.act}>{step.action}</Button>
					</div>
				</section>
			))}
		</>
	);
}
