import type { Agent, Computer, Missing, WorkState } from "@vera/client";
import { Button, Face, type FaceState, Notice, plural, useFormats, useWords, words } from "@vera/ui";
import { useLive } from "./context";
import look from "./Standing.module.css";
import { sentence, toolWords } from "./tools";

const all = words({
	it: {
		thinking: "Sta pensando",
		helpers: plural({ one: "Lavora con {n} aiutante", other: "Lavora con {n} aiutanti" }),
		none: "Non hai ancora un computer collegato: i messaggi aspettano finché ne colleghi uno.",
		removed: "Il computer che aveva questa conversazione è stato rimosso. Collegane un altro per continuare.",
		moved: "Il computer che aveva questa conversazione è stato rimosso. Il prossimo messaggio va a un altro.",
		notHere: "non è autorizzato a lavorare in questo spazio: nessun computer riceve il lavoro.",
		off: "è spento dalle",
		offSince: "è spento dal",
		resumes: "Il lavoro riprende quando si riaccende.",
		unprotected: "i comandi non sono isolati, e ogni comando e scrittura viene chiesto prima.",
		on: "Su",
		bubblewrap: "Manca bubblewrap.",
		refused: "Il sistema non ha permesso l'isolamento:",
		system: "Il sistema non è ancora supportato:",
		off_missing: "L'isolamento è spento.",
		new_git_folders:
			"Nella cartella così com'è, una nuova cartella di git viene spostata dopo essere comparsa e non rifiutata.",
		unknown: "Manca una protezione che questa versione di Vera non conosce.",
		behind: "In sottofondo",
		since: "dalle",
		wakes: "L'agente riprende quando finisce.",
		left: "Resta acceso anche a lavoro finito.",
		stop: "Ferma",
		command: "Comando",
		task: "Aiutante",
		job: "Programma",
	},
	en: {
		thinking: "Thinking",
		helpers: plural({ one: "Working with {n} helper", other: "Working with {n} helpers" }),
		none: "You have no computer connected yet: messages wait until you connect one.",
		removed: "The computer that had this conversation was removed. Connect another one to go on.",
		moved: "The computer that had this conversation was removed. The next message goes to another one.",
		notHere: "is not allowed to work in this space: no computer is given the work.",
		off: "has been off since",
		offSince: "has been off since",
		resumes: "The work resumes when it is on again.",
		unprotected: "commands are not walled in, and each command and write is asked first.",
		on: "On",
		bubblewrap: "Bubblewrap is missing.",
		refused: "The system did not let the wall be made:",
		system: "This system is not supported yet:",
		off_missing: "The wall is off.",
		new_git_folders: "In a folder as it is, a new git folder is moved aside after it appears and not refused.",
		unknown: "A protection this version of Vera does not know is missing.",
		behind: "Running behind",
		since: "since",
		wakes: "The agent goes on when it ends.",
		left: "It stays on after the work is done.",
		stop: "Stop",
		command: "Command",
		task: "Helper",
		job: "Program",
	},
});

/** One plain sentence of what is happening now, beside the face of the agent. */
export function NowLine({ agent, state, now }: { agent: Agent; state: FaceState; now: WorkState["now"] }) {
	const say = useWords(all);
	const tools = useWords(toolWords);
	if (!now?.working) return null;
	const text = now.doing
		? sentence(tools, now.doing.tool, now.doing.intent)
		: now.helpers.length
			? say.helpers(now.helpers.length)
			: say.thinking;
	return (
		<p className={look.now}>
			<Face look={agent.look} state={state} size="small" />
			<span>{text}</span>
		</p>
	);
}

/** What is wrong with where the work runs, one sentence each. */
export function ComputerLines({
	agent,
	computers,
	now,
}: {
	agent: string;
	/** The computers of the person. */
	computers: readonly Computer[];
	now: WorkState["now"];
}) {
	const say = useWords(all);
	const format = useFormats();
	if (!now) return null;
	const computer = now.computer;
	if (!computer) {
		const why = (): string | undefined => {
			switch (now.without) {
				case "limited":
					return `${agent} ${say.notHere}`;
				case "removed":
					return computers.length ? say.moved : say.removed;
				// One connected since takes the conversation.
				case "none_yet":
					return computers.length ? undefined : say.none;
				case null:
					return undefined;
				default:
					now.without satisfies never;
					return undefined;
			}
		};
		const text = why();
		return text ? <Notice tone="warning">{text}</Notice> : null;
	}
	const today = new Date(computer.since).toDateString() === new Date().toDateString();
	return (
		<>
			{!computer.on && (
				<Notice tone="warning">
					{`${computer.name} ${today ? say.off : say.offSince} ${today ? format.time(computer.since) : format.dateTime(computer.since)}. ${say.resumes}`}
				</Notice>
			)}
			{computer.missing && <Unprotected name={computer.name} missing={computer.missing} />}
		</>
	);
}

export function Unprotected({ name, missing }: { name: string; missing: Missing }) {
	const say = useWords(all);
	const why = (): string => {
		switch (missing.missing) {
			case "bubblewrap":
				return say.bubblewrap;
			case "refused":
				return `${say.refused} ${missing.why}.`;
			case "system":
				return `${say.system} ${missing.system}.`;
			case "off":
				return say.off_missing;
			case "new_git_folders":
				return say.new_git_folders;
			case "unknown":
				return say.unknown;
			default:
				missing satisfies never;
				return say.unknown;
		}
	};
	return (
		<Notice tone="warning">
			{missing.missing === "new_git_folders" ? `${say.on} ${name}: ` : `${say.on} ${name} ${say.unprotected} `}
			{why()}
		</Notice>
	);
}

/** What runs behind the work, also after it is done. */
export function Behind() {
	const say = useWords(all);
	const format = useFormats();
	const live = useLive();
	if (!live.behind.length) return null;
	return (
		<section className={look.behind} aria-label={say.behind}>
			<h2>{say.behind}</h2>
			<ul>
				{live.behind.map((one) => (
					<li key={one.id}>
						<span>
							<code>{one.label}</code>
							<small>
								{`${one.kind === "bash" ? say.command : one.kind === "task" ? say.task : say.job}, ${say.since} ${format.time(one.since)}. ${one.wakes ? say.wakes : say.left}`}
							</small>
						</span>
						{live.yours && (
							<Button
								aria-label={`${say.stop}: ${one.label}`}
								busy={live.stopping.has(one.id)}
								onClick={() => live.actions.stopRunning(one.id).catch(() => {})}
							>
								{say.stop}
							</Button>
						)}
					</li>
				))}
			</ul>
		</section>
	);
}
