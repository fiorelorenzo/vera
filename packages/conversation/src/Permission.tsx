import type { Ask, Decision, RequestId } from "@vera/client";
import { Button, Icon, Panel, useWords, words } from "@vera/ui";
import { useEffect, useId, useRef, useState } from "react";
import { Call } from "./Call";
import { useLive } from "./context";
import { held, sha256 } from "./gate";
import look from "./Request.module.css";
import { type Family, familyOf } from "./tools";

const all = words({
	it: {
		command: [
			"vuole eseguire un comando",
			"Esegui il comando",
			"Non eseguire",
			"Consenti i comandi per tutta la sessione",
		],
		write: [
			"vuole scrivere un file",
			"Scrivi il file",
			"Non scrivere",
			"Consenti le scritture di file per tutta la sessione",
		],
		edit: [
			"vuole modificare un file",
			"Modifica il file",
			"Non modificare",
			"Consenti le modifiche ai file per tutta la sessione",
		],
		read: [
			"vuole leggere un file",
			"Consenti la lettura",
			"Non consentire",
			"Consenti le letture per tutta la sessione",
		],
		search: [
			"vuole cercare nei file",
			"Consenti la ricerca",
			"Non consentire",
			"Consenti le ricerche per tutta la sessione",
		],
		web: [
			"vuole aprire un indirizzo web",
			"Apri l'indirizzo",
			"Non aprire",
			"Consenti gli indirizzi web per tutta la sessione",
		],
		helper: [
			"vuole avviare un aiutante",
			"Avvia l'aiutante",
			"Non avviare",
			"Consenti gli aiutanti per tutta la sessione",
		],
		other: ["vuole usare lo strumento", "Consenti lo strumento", "Non consentire", "Consenti"],
		session: "per tutta la sessione",
		on: "Sul computer",
		reaches: "Arriva fuori dalla cartella del lavoro:",
		once: "Il sì vale solo per questa chiamata.",
		call: "La chiamata esatta",
		cut: "Qui c'è solo una parte della chiamata. Apri il resto prima di dire sì.",
		never: "La chiamata completa non è disponibile: si può solo rifiutare.",
		unseen: "Scorri fino alla fine della chiamata per dire sì.",
		show: "Mostra tutto",
		noLine: "Per vedere il resto serve la connessione.",
		other_call: "Il testo ricevuto non corrisponde alla chiamata: si può solo rifiutare.",
		onWay: "Invio della risposta…",
		offline: "La risposta parte quando torna la connessione.",
		refused: "La risposta non è stata accettata. Riprova.",
		notSaved: "La risposta non è stata salvata sul dispositivo. Riprova.",
	},
	en: {
		command: ["wants to run a command", "Run the command", "Do not run", "Allow commands for the whole session"],
		write: ["wants to write a file", "Write the file", "Do not write", "Allow writing files for the whole session"],
		edit: ["wants to edit a file", "Edit the file", "Do not edit", "Allow editing files for the whole session"],
		read: ["wants to read a file", "Allow reading", "Do not allow", "Allow reading for the whole session"],
		search: ["wants to search the files", "Allow the search", "Do not allow", "Allow searches for the whole session"],
		web: [
			"wants to open a web address",
			"Open the address",
			"Do not open",
			"Allow web addresses for the whole session",
		],
		helper: ["wants to start a helper", "Start the helper", "Do not start", "Allow helpers for the whole session"],
		other: ["wants to use the tool", "Allow the tool", "Do not allow", "Allow"],
		session: "for the whole session",
		on: "On the computer",
		reaches: "It reaches outside the folder of the work:",
		once: "A yes covers this call only.",
		call: "The exact call",
		cut: "Only a part of the call is here. Open the rest before saying yes.",
		never: "The whole call is not available: it can only be refused.",
		unseen: "Scroll to the end of the call to say yes.",
		show: "Show all",
		noLine: "To see the rest a connection is needed.",
		other_call: "What arrived does not match the call: it can only be refused.",
		onWay: "Sending the answer…",
		offline: "The answer leaves when the connection is back.",
		refused: "The answer was not accepted. Try again.",
		notSaved: "The answer was not saved on the device. Try again.",
	},
});

type Permission = Extract<Ask, { kind: "permission" }>;

const verbs = (say: (typeof all)["en"], family: Family) =>
	(family === "command" ||
	family === "write" ||
	family === "edit" ||
	family === "read" ||
	family === "search" ||
	family === "web" ||
	family === "helper"
		? say[family]
		: say.other) as [string, string, string, string];

/**
 * A permission: what will happen, where, the exact call, and buttons that name the action. A yes is not possible until
 * the whole call has been on the screen.
 */
export function PermissionCard({
	request,
	ask,
	tool,
}: {
	request: RequestId;
	ask: Permission;
	tool: string | undefined;
}) {
	const say = useWords(all);
	const live = useLive();
	const reason = useId();
	const named = useId();
	/** What was opened and is the call, by the request it was opened for. */
	const [opened, setOpened] = useState<{ of: Permission; text: string }>();
	const [problem, setProblem] = useState<"noLine" | "other_call" | "notSaved">();
	const [opening, setOpening] = useState(false);
	const [pressed, setPressed] = useState(false);
	const [seen, setSeen] = useState<string>();
	const whole = opened?.of === ask ? opened.text : undefined;
	const shown = whole ?? ask.input;
	const end = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		const node = end.current;
		if (!node) return;
		if (typeof IntersectionObserver !== "function") return setSeen(shown);
		const watch = new IntersectionObserver((entries) => {
			if (entries.some((entry) => entry.isIntersecting)) setSeen(shown);
		});
		watch.observe(node);
		return () => watch.disconnect();
	}, [shown]);

	const onWay = live.sending.has(request);
	const refused = live.refused.has(request);
	useEffect(() => {
		if (refused) setPressed(false);
	}, [refused]);
	const why = held(ask.input, ask.cut, whole, seen);
	const family = familyOf(tool);
	const [title, yes, no, session] = verbs(say, family);
	const busy = onWay || pressed;

	const decide = (decision: Decision) => {
		if (busy || (decision !== "deny" && why)) return;
		setPressed(true);
		setProblem(undefined);
		live.actions.decide(request, decision).catch(() => {
			setPressed(false);
			setProblem("notSaved");
		});
	};
	const show = async () => {
		if (!ask.step || opening) return;
		setOpening(true);
		setProblem(undefined);
		try {
			const detail = await live.actions.openStep(ask.step);
			if (detail?.input == null) setProblem("noLine");
			else if ((await sha256(detail.input)) !== ask.cut) setProblem("other_call");
			else setOpened({ of: ask, text: detail.input });
		} catch {
			setProblem("noLine");
		} finally {
			setOpening(false);
		}
	};

	return (
		<div data-request={request}>
			<Panel
				namedBy={named}
				stacked
				title={`${live.agent} ${title}${tool && family === "other" ? ` ${tool}` : ""}`}
				foot={
					<>
						<Button kind="quiet" aria-disabled={busy || undefined} onClick={() => decide("deny")}>
							{no}
						</Button>
						{ask.for_session && (
							<Button
								aria-disabled={busy || !!why || undefined}
								aria-describedby={why ? reason : undefined}
								onClick={() => decide("allow_for_session")}
							>
								{family === "other" ? `${session} ${tool ?? ""} ${say.session}` : session}
							</Button>
						)}
						<Button
							kind="main"
							aria-disabled={busy || !!why || undefined}
							aria-describedby={why ? reason : undefined}
							onClick={() => decide("allow")}
						>
							{yes}
						</Button>
					</>
				}
			>
				{live.computer && (
					<p className={look.where}>
						{say.on} <strong>{live.computer}</strong>
					</p>
				)}
				{ask.reaches.length > 0 && (
					<div className={look.reaches}>
						<p>
							<Icon name="warning" />
							{say.reaches}
						</p>
						<ul>
							{ask.reaches.map((place) => (
								<li key={place}>
									<code>{place}</code>
								</li>
							))}
						</ul>
						<p>{say.once}</p>
					</div>
				)}
				{/* The title of the computer may leave out anything: where the input is there, it is what is read. */}
				<p id={named} className={shown ? "unseen" : look.call}>
					{ask.call}
				</p>
				{shown && <Call input={shown} />}
				<span ref={end} data-end="" />
				{ask.cut && !whole && ask.step && (
					<Button busy={opening} onClick={show}>
						{say.show}
					</Button>
				)}
				{why && (
					<p id={reason} className={look.why}>
						{say[why === "never" || (!ask.step && why === "cut") ? "never" : why]}
					</p>
				)}
				<p role="status" className={look.why}>
					{onWay ? (live.offline ? say.offline : say.onWay) : ""}
					{refused ? say.refused : ""}
					{problem ? say[problem] : ""}
				</p>
			</Panel>
		</div>
	);
}
