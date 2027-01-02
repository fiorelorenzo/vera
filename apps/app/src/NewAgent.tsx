import { type Agent, type AgentId, createAgent, type Look } from "@vera/client";
import { announce, Button, Field, IconButton, LookChooser, Notice, useWords, words } from "@vera/ui";
import { type FormEvent, useState } from "react";
import { failureOf, failures } from "./failures";
import look from "./NewAgent.module.css";
import { suggest } from "./suggest";

const all = words({
	it: { name: "Nome", another: "Un altro", create: "Crea" },
	en: { name: "Name", another: "Another one", create: "Create" },
});

/** The longest name the field takes, as the prototype's. */
const LONGEST = 12;

/** A mark is the first letter of the name, whatever it becomes. */
const marked = (chosen: Look, name: string): Look =>
	"mark" in chosen ? { colour: chosen.colour, mark: name.trim().charAt(0).toUpperCase() || "A" } : chosen;

/** Makes an agent of the person's own. It comes ready, with a name and a look: one press and it exists. */
export function NewAgent({
	agents,
	focus,
	onMade,
}: {
	agents: readonly Agent[];
	/** With a keyboard at hand the name is there to be written over, and Enter makes the agent. */
	focus: boolean;
	onMade(agent: AgentId): void;
}) {
	const say = useWords(all);
	const said = useWords(failures);
	const [turn, setTurn] = useState(0);
	// Kept as it was offered: the team changes when the agent is made, and the screen must not.
	const [offered] = useState(() => suggest(agents, 0));
	const [chosen, setChosen] = useState<Look>(offered.look);
	const [name, setName] = useState(offered.name);
	const another = () => {
		const next = suggest(agents, turn + 1);
		setTurn(turn + 1);
		setName(next.name);
		setChosen(next.look);
	};
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<string>();
	const called = name.trim();

	const create = async (event: FormEvent) => {
		event.preventDefault();
		if (!called || busy) return;
		setBusy(true);
		setFailed(undefined);
		try {
			onMade(await createAgent(called, marked(chosen, called)));
		} catch (error) {
			const why = said[failureOf(error)];
			setFailed(why);
			announce(why);
			setBusy(false);
		}
	};

	return (
		<form className={look.new} onSubmit={create}>
			<LookChooser look={marked(chosen, name)} onChange={setChosen} name={name} states>
				<Field
					label={say.name}
					value={name}
					onChange={setName}
					maxLength={LONGEST}
					autoFocus={focus}
					// What is there is a suggestion: writing takes its place.
					onFocus={(event) => event.target.select()}
				/>
			</LookChooser>
			{failed && <Notice tone="warning">{failed}</Notice>}
			<div className={look.foot}>
				<IconButton icon="renew" label={say.another} onClick={another} />
				<Button type="submit" kind="main" busy={busy} disabled={!called}>
					{called ? `${say.create} ${called}` : say.create}
				</Button>
			</div>
		</form>
	);
}
