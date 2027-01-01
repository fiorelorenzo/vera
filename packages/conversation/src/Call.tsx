import { useWords, words } from "@vera/ui";
import { useMemo, useState } from "react";
import { indented } from "./gate";
import { type Part, parts, patch, visible } from "./parts";
import look from "./Request.module.css";

const all = words({
	it: {
		call: "Cosa farà",
		why: "A cosa serve, secondo l'agente",
		exact: "Mostra la chiamata esatta",
		hide: "Nascondi la chiamata esatta",
		exactName: "La chiamata esatta",
		yes: "sì",
		no: "no",
		none: "nessuno",
		empty: "vuoto",
		file: "File",
		find: "Va via",
		rep: "Arriva al suo posto",
		repn: "Arriva al suo posto, in ogni punto",
		before: "Arriva prima",
		after: "Arriva dopo",
		command: "Comando",
		content: "Contenuto",
		cwd: "Cartella",
		timeout: "Tempo massimo in secondi",
		url: "Indirizzo",
		pattern: "Cosa cercare",
		query: "Cosa cercare",
		paths: "Dove",
		context: "Contesto",
		tasks: "Aiutanti",
		name: "Nome",
		agent: "Tipo di aiutante",
		task: "Compito",
		solutionSpace: "Quanto può scegliere da sé",
		env: "Variabili",
		pty: "Con un terminale",
		code: "Codice",
		input: "Testo",
		ops: "Sostituzioni",
		pat: "Va via",
		out: "Arriva al suo posto",
	},
	en: {
		call: "What it will do",
		why: "What it is for, as the agent says",
		exact: "Show the exact call",
		hide: "Hide the exact call",
		exactName: "The exact call",
		yes: "yes",
		no: "no",
		none: "none",
		empty: "empty",
		file: "File",
		find: "Goes",
		rep: "Comes in its place",
		repn: "Comes in its place, everywhere",
		before: "Comes before",
		after: "Comes after",
		command: "Command",
		content: "Content",
		cwd: "Folder",
		timeout: "Time limit in seconds",
		url: "Address",
		pattern: "What to look for",
		query: "What to look for",
		paths: "Where",
		context: "Context",
		tasks: "Helpers",
		name: "Name",
		agent: "Kind of helper",
		task: "Task",
		solutionSpace: "How much it may choose by itself",
		env: "Variables",
		pty: "With a terminal",
		code: "Code",
		input: "Text",
		ops: "Replacements",
		pat: "Goes",
		out: "Comes in its place",
	},
});

type Words = (typeof all)["en"];

const OTHER_NAMES: Record<string, keyof Words> = {
	path: "file",
	file_path: "file",
	old_text: "find",
	old_string: "find",
	new_text: "rep",
	new_string: "rep",
};
/* Read as code, character by character. */
const CODE = new Set<string>(["command", "code", "content", "find", "rep", "env", "pat", "out"]);

/* The names of inputs that have words of their own: never one of the card's own words, whatever a tool calls a field. */
const FIELDS = new Set<string>(
	"file find rep before after command content cwd timeout url pattern query paths context tasks name agent task solutionSpace env pty code input ops pat out".split(
		" ",
	),
);

const known = (field: string): keyof Words | undefined =>
	Object.hasOwn(OTHER_NAMES, field) ? OTHER_NAMES[field] : FIELDS.has(field) ? (field as keyof Words) : undefined;

function Value({ part, field, say }: { part: Part; field: string; say: Words }) {
	if (part.kind === "word") {
		const word = part.text === "true" ? say.yes : part.text === "false" ? say.no : undefined;
		return <span>{word ?? (part.text === "null" ? say.none : part.text)}</span>;
	}
	if (part.kind === "text") {
		if (part.text === "") return <em>{say.empty}</em>;
		const changes = field === "input" ? patch(part.text) : undefined;
		if (changes)
			return (
				<div className={look.parts}>
					{changes.map((change, at) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: the lines of one text never move
						<div key={at}>
							<p className={look.name}>
								{change.op === "open" ? say.file : change.op === "other" ? change.head : say[change.op]}
							</p>
							{/* Also what stands beside another word than open: nothing of the call is left out. */}
							{change.op !== "other" && change.head !== "" && <code>{change.head}</code>}
							{change.body !== "" && <pre data-op={change.op}>{change.body}</pre>}
						</div>
					))}
				</div>
			);
		return CODE.has(known(field) ?? field) || part.text.includes("\n") ? (
			<pre>{part.text}</pre>
		) : (
			<span>{part.text}</span>
		);
	}
	if (part.kind === "list") {
		if (!part.of.length) return <em>{say.none}</em>;
		return (
			<ol>
				{part.of.map((one, at) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: the entries of one call never move
					<li key={at}>
						<Value part={one} field={field} say={say} />
					</li>
				))}
			</ol>
		);
	}
	if (!part.of.length) return <em>{say.none}</em>;
	return <Fields of={part.of} say={say} />;
}

function Fields({ of, say }: { of: [string, Part][]; say: Words }) {
	return (
		<dl className={look.parts}>
			{of.map(([field, part], at) => {
				const name = known(field);
				return (
					// biome-ignore lint/suspicious/noArrayIndexKey: two fields can have the same name
					<div key={at}>
						{/* An edit written as one text says its files and changes itself: the name over it is not drawn. */}
						<dt className={field === "input" && part.kind === "text" && patch(part.text) ? "unseen" : look.name}>
							{name ? say[name] : field.replaceAll("_", " ")}
						</dt>
						<dd>
							<Value part={part} field={field} say={say} />
						</dd>
					</div>
				);
			})}
		</dl>
	);
}

type Helper = { said: string; rest: [string, Part][] };

/**
 * One sentence for each helper a call starts, "Foto: Cerca le foto", with what the sentence does not say of it, and
 * every other field of the call: nothing is left out, and nothing of a text is changed. Nothing when one helper says no
 * task.
 */
function sentences(of: [string, Part][]): { helpers: Helper[]; others: [string, Part][] } | undefined {
	const tasks = of.find(([field]) => field === "tasks");
	if (tasks?.[1].kind !== "list" || !tasks[1].of.length) return;
	const helpers: Helper[] = [];
	for (const one of tasks[1].of) {
		if (one.kind !== "fields") return;
		// The first of each name: a second one is a field like any other.
		const first = (name: string) => one.of.find(([called]) => called === name);
		const said = (entry: [string, Part] | undefined) => (entry?.[1].kind === "text" ? entry[1].text : "");
		const task = first("task");
		const name = first("name");
		if (!said(task).trim()) return;
		const named = said(name).trim() !== "";
		helpers.push({
			said: named ? `${said(name)}: ${said(task)}` : said(task),
			rest: one.of.filter((entry) => entry !== task && !(named && entry === name)),
		});
	}
	return { helpers, others: of.filter((entry) => entry !== tasks) };
}

/**
 * A call by its parts, every field of it: what the agent says it is for as a sentence, a command as a command, an edit
 * as what goes and what comes. The exact text is one press away, and is all there is when it cannot be read in parts.
 */
export function Call({
	input,
	helpers = false,
	more = false,
}: {
	input: string;
	/** A call that starts helpers: each is a sentence first, and what it does not say is under it. */
	helpers?: boolean;
	/** There is more of the call to open first: then the way to it is the only one offered. */
	more?: boolean;
}) {
	const say = useWords(all);
	const [exact, setExact] = useState(false);
	const read = useMemo(() => parts(input), [input]);
	const laid = useMemo(() => (exact || read?.kind !== "fields" ? indented(visible(input)) : ""), [input, exact, read]);
	const text = (
		<figure className={look.input} aria-label={say.exactName}>
			<pre>{laid}</pre>
		</figure>
	);
	if (read?.kind !== "fields") return <div data-call="">{text}</div>;
	// What the agent says it is for is the one field its program adds to every call.
	const why = read.of.filter(([field, part]) => field === "i" && part.kind === "text");
	const rest = read.of.filter((entry) => !why.includes(entry));
	const named = helpers ? sentences(rest) : undefined;
	return (
		<div className={look.call} data-call="">
			{why.map(([, part], at) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: two fields can have the same name
				<p key={at}>
					<span className={look.name}>{say.why}</span>
					{part.kind === "text" && part.text}
				</p>
			))}
			{rest.length > 0 && (
				<figure className={look.input} aria-label={say.call}>
					{named ? (
						<>
							<ul className={look.said}>
								{named.helpers.map((helper, at) => (
									// biome-ignore lint/suspicious/noArrayIndexKey: the helpers of one call never move
									<li key={at}>
										<p>{helper.said}</p>
										{helper.rest.length > 0 && <Fields of={helper.rest} say={say} />}
									</li>
								))}
							</ul>
							{named.others.length > 0 && <Fields of={named.others} say={say} />}
						</>
					) : (
						<Fields of={rest} say={say} />
					)}
				</figure>
			)}
			{!more && (
				<button type="button" className={look.exact} aria-expanded={exact} onClick={() => setExact(!exact)}>
					{exact ? say.hide : say.exact}
				</button>
			)}
			{exact && !more && text}
		</div>
	);
}
