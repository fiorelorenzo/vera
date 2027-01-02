import { type AgentId, type ModelChoices, modelChoices, setModelChoice } from "@vera/client";
import { announce, Notice, useWords, words } from "@vera/ui";
import { useEffect, useState } from "react";

const all = words({
	it: {
		unseeing: (model: string) => `${model} non vede le immagini.`,
		use: (model: string, agent: string) => `Usa ${model} per ${agent}`,
		byUse: "Si paga a consumo.",
		nobody: "Nessun modello che puoi usare ora vede le immagini: l’agente riceve il file.",
		notChosen: "Non riesco a cambiare modello.",
		chosen: (model: string, agent: string) => `Ora ${agent} usa ${model}.`,
	},
	en: {
		unseeing: (model: string) => `${model} can’t see pictures.`,
		use: (model: string, agent: string) => `Use ${model} for ${agent}`,
		byUse: "It is paid by use.",
		nobody: "No model you can use now sees pictures: the agent gets the file.",
		notChosen: "Couldn’t change the model.",
		chosen: (model: string, agent: string) => `${agent} now uses ${model}.`,
	},
});

/** The agent a field writes to: as its chat, or for a job. */
export type Reader = { agent: AgentId; name: string; chat: boolean };

/**
 * One line over a field with a picture in it, when the model that would answer cannot see it, with the model that can
 * one press away. What cannot be asked, as without a connection, says nothing: the message goes either way.
 */
export function Unseen({ reader }: { reader: Reader }) {
	const say = useWords(all);
	const [shown, setShown] = useState<{ agent: AgentId; choices: ModelChoices }>();
	const [choosing, setChoosing] = useState(false);
	const [failed, setFailed] = useState(false);
	const { agent, name, chat } = reader;
	useEffect(() => {
		let gone = false;
		setFailed(false);
		modelChoices(agent).then(
			(choices) => gone || setShown({ agent, choices }),
			() => {},
		);
		return () => {
			gone = true;
		};
	}, [agent]);

	const kind = chat ? "chat" : "complex";
	const choices = shown?.agent === agent ? shown.choices : undefined;
	const unseeing = choices?.rows.find((row) => row.kind === kind)?.unseeing;
	if (!choices || !unseeing) return null;
	const { model, instead } = unseeing;
	if (!instead) return <Notice tone="warning">{say.nobody}</Notice>;

	const choose = async () => {
		setChoosing(true);
		setFailed(false);
		const { choice } = choices;
		try {
			const next = await setModelChoice(agent, { ...choice, chains: { ...choice.chains, [kind]: instead.chain } });
			setShown({ agent, choices: next });
			announce(say.chosen(instead.model.name, name));
		} catch {
			setFailed(true);
		}
		setChoosing(false);
	};
	return (
		<Notice
			tone="warning"
			action={{ label: say.use(instead.model.name, name), busy: choosing, onAct: () => void choose() }}
		>
			{say.unseeing(model.name)}
			{instead.model.by_use && ` ${say.byUse}`}
			{failed && ` ${say.notChosen}`}
		</Notice>
	);
}
