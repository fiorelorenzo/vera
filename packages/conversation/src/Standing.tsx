import type { Agent, Computer, Missing, WorkState } from "@vera/client";
import { Dots, Face, type FaceState, IconButton, Notice, plural, useFormats, useLong, useWords, words } from "@vera/ui";
import { type ReactNode, useContext } from "react";
import { LiveContext, useLive } from "./context";
import look from "./Standing.module.css";
import { sentence, toolWords } from "./tools";

const all = words({
	it: {
		thinking: "Sta pensando",
		still: "Sta pensando da un po'",
		canStop: "puoi fermarlo",
		helpers: plural({ one: "Lavora con {n} aiutante", other: "Lavora con {n} aiutanti" }),
		none: "Non hai ancora un computer collegato: i messaggi aspettano finché ne colleghi uno.",
		removed: "Il computer che aveva questa conversazione è stato rimosso. Collegane un altro per continuare.",
		moved: "Il computer che aveva questa conversazione è stato rimosso. Il prossimo messaggio va a un altro.",
		notHere: "non è autorizzato a lavorare in questo spazio: nessun computer riceve il lavoro.",
		off: "è spento dalle",
		offSince: "è spento dal",
		resumes: "Il lavoro riprende quando si riaccende.",
		unprotected: "manca una protezione: ogni comando e ogni scrittura viene chiesto prima.",
		fix: "Come si risolve",
		install: "Su Ubuntu un amministratore installa il pacchetto che serve:",
		apparmor: "Su Ubuntu 24.04 e successivi di solito lo impedisce AppArmor. Un amministratore lo consente così:",
		on: "Su",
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
		still: "Has been thinking for a while",
		canStop: "you can stop it",
		helpers: plural({ one: "Working with {n} helper", other: "Working with {n} helpers" }),
		none: "You have no computer connected yet: messages wait until you connect one.",
		removed: "The computer that had this conversation was removed. Connect another one to go on.",
		moved: "The computer that had this conversation was removed. The next message goes to another one.",
		notHere: "is not allowed to work in this space: no computer is given the work.",
		off: "has been off since",
		offSince: "has been off since",
		resumes: "The work resumes when it is on again.",
		unprotected: "a protection is missing: each command and each write is asked first.",
		fix: "How to fix it",
		install: "On Ubuntu an administrator installs the package it needs:",
		apparmor: "On Ubuntu 24.04 and later it is usually AppArmor that forbids it. An administrator allows it with:",
		on: "On",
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

/** How long thinking goes on before it is said that it is long. */
const THINKING_MS = 60_000;

/** One plain sentence of what is happening now, beside the face of the agent. */
export function NowLine({ agent, state, now }: { agent: Agent; state: FaceState; now: WorkState["now"] }) {
	const say = useWords(all);
	const tools = useWords(toolWords);
	// Where nothing says whose the work is, no way out is promised.
	const yours = useContext(LiveContext)?.yours;
	const long = useLong(!!now?.working && !now.doing && !now.helpers.length, THINKING_MS);
	if (!now?.working) return null;
	const text = now.doing
		? sentence(tools, now.doing.tool, now.doing.intent)
		: now.helpers.length
			? say.helpers(now.helpers.length)
			: !long
				? say.thinking
				: yours
					? `${say.still}: ${say.canStop}`
					: say.still;
	return (
		<p className={look.now}>
			<Face look={agent.look} state={state} size="small" />
			<span>
				{text} <Dots />
			</span>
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

/* The same step the computer prints when it is AppArmor that stands in the way. Shown, never run. */
const INSTALL = "sudo apt install bubblewrap";
const APPARMOR = `sudo tee /etc/apparmor.d/bwrap >/dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
PROFILE
sudo apparmor_parser -r /etc/apparmor.d/bwrap`;

export function Unprotected({ name, missing }: { name: string; missing: Missing }) {
	const say = useWords(all);
	/* Behind a press: what is missing by its name, for who sets the computer up. */
	const how = (): ReactNode => {
		switch (missing.missing) {
			case "bubblewrap":
				return (
					<>
						<p>{say.install}</p>
						<pre>{INSTALL}</pre>
					</>
				);
			case "refused":
				return (
					<>
						<p>{`${say.refused} ${missing.why}`}</p>
						<p>{say.apparmor}</p>
						<pre>{APPARMOR}</pre>
					</>
				);
			case "system":
				return <p>{`${say.system} ${missing.system}.`}</p>;
			case "off":
				return <p>{say.off_missing}</p>;
			case "unknown":
				return <p>{say.unknown}</p>;
			// The sentence above says all there is of it.
			case "new_git_folders":
				return undefined;
			default:
				missing satisfies never;
				return undefined;
		}
	};
	const known = how();
	const sentence =
		missing.missing === "new_git_folders"
			? `${say.on} ${name}: ${say.new_git_folders}`
			: `${say.on} ${name} ${say.unprotected}`;
	return (
		<>
			<Notice tone="warning">{sentence}</Notice>
			{known && (
				<details className={look.fix}>
					<summary>{say.fix}</summary>
					{known}
				</details>
			)}
		</>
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
								{/* The agent waits for this one to end. */}
								{one.wakes && (
									<>
										{" "}
										<Dots />
									</>
								)}
							</small>
						</span>
						{live.yours && (
							<IconButton
								icon="stop"
								label={`${say.stop}: ${one.label}`}
								busy={live.stopping.has(one.id)}
								onClick={() => live.actions.stopRunning(one.id).catch(() => {})}
							/>
						)}
					</li>
				))}
			</ul>
		</section>
	);
}
