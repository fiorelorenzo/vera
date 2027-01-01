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
		other: "Usa uno strumento",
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
		other: "Using a tool",
		steps: plural({ one: "{n} step", other: "{n} steps" }),
		failed: plural({ one: "{n} failed", other: "{n} failed" }),
	},
});

/** One plain sentence of a step: the agent's own words when it gave them. */
export const sentence = (say: (typeof toolWords)["en"], tool: string, intent: string | null): string =>
	intent?.trim() || (familyOf(tool) === "other" ? `${say.other}: ${tool}` : say[familyOf(tool)]);
