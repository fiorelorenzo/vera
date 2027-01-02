import { plural, words } from "@vera/ui";

/* The tools the person meets, in the words of what they do. One that is not here is said by its own name. */
const FAMILIES = {
	bash: "command",
	eval: "command",
	python: "command",
	write: "write",
	edit: "edit",
	ast_edit: "edit",
	read: "read",
	glob: "search",
	grep: "search",
	find: "search",
	web_search: "web",
	web_fetch: "web",
	fetch: "web",
	browser: "web",
	task: "helper",
	wait: "wait",
	job: "wait",
	ask: "ask",
	todo: "plan",
	todo_write: "plan",
	describe_changes: "describe",
	answer_comment: "reply",
	open_pull_request: "publish",
} as const;

export type Family = (typeof FAMILIES)[keyof typeof FAMILIES] | "other";

export const familyOf = (tool: string | undefined): Family =>
	(tool && Object.hasOwn(FAMILIES, tool) && FAMILIES[tool as keyof typeof FAMILIES]) || "other";

export const toolWords = words({
	it: {
		command: "Esegue un comando",
		write: "Scrive un file",
		edit: "Modifica un file",
		read: "Legge un file",
		search: "Cerca nei file",
		web: "Legge dal web",
		helper: "Avvia un aiutante",
		wait: "Aspetta",
		ask: "Fa una domanda",
		plan: "Aggiorna il piano",
		describe: "Descrive le modifiche",
		reply: "Risponde a un commento",
		publish: "Apre una pull request",
		other: "Usa uno strumento",
		ran: {
			command: "Ha eseguito un comando",
			write: "Ha scritto un file",
			edit: "Ha modificato un file",
			read: "Ha letto un file",
			search: "Ha cercato nei file",
			web: "Ha letto dal web",
			helper: "Ha avviato un aiutante",
			wait: "Ha aspettato",
			ask: "Ha fatto una domanda",
			plan: "Ha aggiornato il piano",
			describe: "Ha descritto le modifiche",
			reply: "Ha risposto a un commento",
			publish: "Ha chiesto di aprire una pull request",
			other: "Ha usato uno strumento",
		},
		steps: plural({ one: "{n} passaggio", other: "{n} passaggi" }),
		failed: plural({ one: "{n} non riuscito", other: "{n} non riusciti" }),
	},
	en: {
		command: "Running a command",
		write: "Writing a file",
		edit: "Editing a file",
		read: "Reading a file",
		search: "Searching the files",
		web: "Reading from the web",
		helper: "Starting a helper",
		wait: "Waiting",
		ask: "Asking a question",
		plan: "Updating the plan",
		describe: "Describing the changes",
		reply: "Answering a comment",
		publish: "Opening a pull request",
		other: "Using a tool",
		ran: {
			command: "Ran a command",
			write: "Wrote a file",
			edit: "Edited a file",
			read: "Read a file",
			search: "Searched the files",
			web: "Read from the web",
			helper: "Started a helper",
			wait: "Waited",
			ask: "Asked a question",
			plan: "Updated the plan",
			describe: "Described the changes",
			reply: "Answered a comment",
			publish: "Asked to open a pull request",
			other: "Used a tool",
		},
		steps: plural({ one: "{n} step", other: "{n} steps" }),
		failed: plural({ one: "{n} failed", other: "{n} failed" }),
	},
});

/** The longest a line of one sentence is. */
const LONGEST = 200;

/** One plain sentence of a step: the agent's own words when it gave them, in the past once it is over. */
export function sentence(say: (typeof toolWords)["en"], tool: string, intent: string | null, over = false): string {
	const own = intent?.trim();
	if (own) return own.length > LONGEST ? `${own.slice(0, LONGEST)}…` : own;
	const words = over ? say.ran : say;
	return familyOf(tool) === "other" ? `${words.other}: ${tool}` : words[familyOf(tool)];
}
