import { type AgentId, type Colour, createAgent, type Look } from "@vera/client";
import {
	announce,
	Button,
	CHARACTERS,
	COLOURS,
	Field,
	IconButton,
	LookChooser,
	Notice,
	useWords,
	words,
} from "@vera/ui";
import { type FormEvent, useState } from "react";
import { failureOf, failures } from "./failures";
import look from "./NewAgent.module.css";

const all = words({
	it: { name: "Nome", random: "Aspetto a caso", create: "Crea" },
	en: { name: "Name", random: "A look by chance", create: "Create" },
});

/** The longest name the field takes, as the prototype's. */
const LONGEST = 12;

const one = <T,>(of: readonly T[]) => of[Math.floor(Math.random() * of.length)] as T;
const chance = (): Look => ({ colour: one<Colour>(COLOURS), character: one(CHARACTERS) });

/** A mark is the first letter of the name, whatever it becomes. */
const marked = (chosen: Look, name: string): Look =>
	"mark" in chosen ? { colour: chosen.colour, mark: name.trim().charAt(0).toUpperCase() || "A" } : chosen;

/** Makes an agent of the person's own: its name and its look. */
export function NewAgent({ onMade }: { onMade(agent: AgentId): void }) {
	const say = useWords(all);
	const said = useWords(failures);
	const [chosen, setChosen] = useState<Look>(chance);
	const [name, setName] = useState("");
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
				<Field label={say.name} value={name} onChange={setName} maxLength={LONGEST} />
			</LookChooser>
			{failed && <Notice tone="warning">{failed}</Notice>}
			<div className={look.foot}>
				<IconButton icon="renew" label={say.random} onClick={() => setChosen(chance())} />
				<Button type="submit" kind="main" busy={busy} disabled={!called}>
					{called ? `${say.create} ${called}` : say.create}
				</Button>
			</div>
		</form>
	);
}
