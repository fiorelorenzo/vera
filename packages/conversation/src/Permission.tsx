import type { Ask, Decision, RequestId } from "@vera/client";
import { Button, Dots, Icon, Panel, plural, useWords, words } from "@vera/ui";
import { type MouseEvent, useEffect, useId, useRef, useState } from "react";
import { Call } from "./Call";
import { useLive } from "./context";
import { focused } from "./focus";
import { held, sha256 } from "./gate";
import { useGrounds } from "./Mode";
import look from "./Request.module.css";
import { useSeenWhole } from "./seen";
import { useStill } from "./still";
import { type Family, familyOf } from "./tools";

const all = words({
	it: {
		command: ["vuole eseguire un comando", "Esegui", "Non eseguire"],
		write: ["vuole scrivere un file", "Scrivi", "Non scrivere"],
		edit: ["vuole modificare un file", "Modifica", "Non modificare"],
		read: ["vuole leggere un file", "Leggi", "Non leggere"],
		search: ["vuole cercare nei file", "Cerca", "Non cercare"],
		web: ["vuole aprire un indirizzo web", "Apri", "Non aprire"],
		helper: ["vuole avviare un aiutante", "Avvia", "Non avviare"],
		other: ["vuole usare lo strumento", "Consenti", "Non consentire"],
		publish: ["vuole aprire una pull request", "Pubblica", "Non pubblicare"],
		messages: plural({ one: "Messaggio del commit", other: "Messaggi dei {n} commit" }),
		on: "Sul computer",
		reaches: "Arriva fuori dalla cartella del lavoro:",
		once: "Il sì vale solo per questa chiamata.",
		network: ["vuole collegarsi a questo computer o alla sua rete", "Collega", "Non collegare"],
		near: "È vicino al tuo computer:",
		turn: "Il sì vale fino alla fine di questo turno.",
		running: "Il sì vale finché il lavoro resta acceso, su questa rete.",
		call: "La chiamata esatta",
		cut: "Qui c'è solo una parte della chiamata. Apri il resto prima di dire sì.",
		never: "La chiamata completa non è disponibile: si può solo rifiutare.",
		unseen: "Leggi tutta la chiamata, dall'inizio alla fine, per dire sì.",
		theirs: "Decide chi ha avviato il lavoro.",
		early: "La scheda si era appena mossa: premi di nuovo.",
		show: "Mostra tutto",
		noLine: "Per vedere il resto serve la connessione.",
		other_call: "Il testo ricevuto non corrisponde alla chiamata: si può solo rifiutare.",
		onWay: "Invio della risposta",
		offline: "La risposta parte quando torna la connessione.",
		refused: "La risposta non è stata accettata. Riprova.",
		notSaved: "La risposta non è stata salvata sul dispositivo. Riprova.",
	},
	en: {
		command: ["wants to run a command", "Run", "Don't run"],
		write: ["wants to write a file", "Write", "Don't write"],
		edit: ["wants to edit a file", "Edit", "Don't edit"],
		read: ["wants to read a file", "Read", "Don't read"],
		search: ["wants to search the files", "Search", "Don't search"],
		web: ["wants to open a web address", "Open", "Don't open"],
		helper: ["wants to start a helper", "Start", "Don't start"],
		other: ["wants to use the tool", "Allow", "Don't allow"],
		publish: ["wants to open a pull request", "Publish", "Don't publish"],
		messages: plural({ one: "Commit message", other: "The {n} commit messages" }),
		on: "On the computer",
		reaches: "It reaches outside the folder of the work:",
		once: "A yes covers this call only.",
		network: ["wants to connect to this computer or its network", "Connect", "Do not connect"],
		near: "It is near your computer:",
		turn: "A yes lasts until this turn ends.",
		running: "A yes lasts while the work keeps running, on this network.",
		call: "The exact call",
		cut: "Only a part of the call is here. Open the rest before saying yes.",
		never: "The whole call is not available: it can only be refused.",
		unseen: "Read the whole call, from its start to its end, to say yes.",
		theirs: "Who gave the work decides.",
		early: "The card had just moved: press again.",
		show: "Show all",
		noLine: "To see the rest a connection is needed.",
		other_call: "What arrived does not match the call: it can only be refused.",
		onWay: "Sending the answer",
		offline: "The answer leaves when the connection is back.",
		refused: "The answer was not accepted. Try again.",
		notSaved: "The answer was not saved on the device. Try again.",
	},
});

type Permission = Extract<Ask, { kind: "permission" }>;

/** The title and the text of a pull request, when the call is whole enough to be read. */
function said(input: string): { title: string; body: string } | undefined {
	let call: unknown;
	try {
		call = JSON.parse(input);
	} catch {
		return undefined;
	}
	if (!call || typeof call !== "object" || !("title" in call) || !("body" in call)) return undefined;
	const { title, body } = call;
	return typeof title === "string" && typeof body === "string" ? { title, body } : undefined;
}

const verbs = (say: (typeof all)["en"], family: Family) =>
	(family === "command" ||
	family === "write" ||
	family === "edit" ||
	family === "read" ||
	family === "search" ||
	family === "web" ||
	family === "helper" ||
	family === "publish"
		? say[family]
		: say.other) as [string, string, string];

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
	const grounds = useGrounds();
	const live = useLive();
	const reason = useId();
	const named = useId();
	/** What was opened and is the call, by the request it was opened for. */
	const [opened, setOpened] = useState<{ of: Permission; text: string }>();
	const [problem, setProblem] = useState<"noLine" | "other_call" | "notSaved">();
	const [opening, setOpening] = useState(false);
	const [pressed, setPressed] = useState(false);
	/** Which of the two was pressed, which is the one that carries the mark of the wait. */
	const [chose, setChose] = useState<Decision>();
	const whole = opened?.of === ask ? opened.text : undefined;
	const shown = whole ?? ask.input;
	const call = useRef<HTMLDivElement>(null);
	/* All that a yes is given to has to be seen: the computer, the places it reaches and the call. */
	const key = `${shown}\0${ask.reaches.join("\0")}`;
	const seen = useSeenWhole(call, key);
	const card = useRef<HTMLDivElement>(null);
	const still = useStill(card);

	const onWay = live.sending.has(request);
	const refusal = live.refused.get(request);
	// The press is held until the core says that the answer is on its way, which holds it from then on.
	useEffect(() => {
		if (onWay || refusal) setPressed(false);
	}, [onWay, refusal]);
	const why = held(ask.input, ask.cut, whole, seen === key ? shown : undefined);
	// A connection is not a call of a tool: what raised it is a program, whatever it is.
	const family = ask.lasts ? "other" : familyOf(tool);
	const [title, yes, no] = ask.lasts ? say.network : verbs(say, family);
	const busy = onWay || pressed;
	/** What goes out, in the words it goes with: the exact call is below it. */
	const outgoing = family === "publish" ? said(shown) : undefined;

	const decide = (event: MouseEvent, decision: Decision) => {
		if (busy || !still.accepts(event) || (decision !== "deny" && why)) return;
		setPressed(true);
		setChose(decision);
		setProblem(undefined);
		// Whoever answers from here goes on reading from the end.
		card.current?.dispatchEvent(new CustomEvent("vera-answered", { bubbles: true }));
		live.actions.decide(request, decision).catch(() => {
			setPressed(false);
			setProblem("notSaved");
		});
	};
	const show = async () => {
		if (!ask.step || opening) return;
		setOpening(true);
		setProblem(undefined);
		// The person reads from here: the conversation stops following its end.
		card.current?.dispatchEvent(new CustomEvent("vera-reading", { bubbles: true }));
		try {
			const detail = await live.actions.openStep(ask.step);
			if (detail?.input == null) setProblem("noLine");
			else if ((await sha256(detail.input)) !== ask.cut) setProblem("other_call");
			else {
				setOpened({ of: ask, text: detail.input });
				card.current?.scrollIntoView({ block: "start" });
			}
		} catch {
			setProblem("noLine");
		} finally {
			setOpening(false);
		}
	};

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: not a control, it only watches where a press begins and who has the focus
		<div
			ref={card}
			data-request={request}
			data-waiting=""
			tabIndex={-1}
			onFocus={() => {
				focused.request = request;
			}}
			onPointerDownCapture={still.onPointerDownCapture}
		>
			<Panel
				namedBy={named}
				title={`${live.agent} ${title}${tool && family === "other" && !ask.lasts ? ` ${tool}` : ""}`}
				foot={
					live.yours && (
						<>
							<Button
								kind="quiet"
								busy={busy && chose === "deny"}
								aria-disabled={busy || undefined}
								onClick={(event) => decide(event, "deny")}
							>
								{no}
							</Button>
							<Button
								kind="main"
								busy={busy && chose === "allow"}
								aria-disabled={busy || !!why || undefined}
								aria-describedby={why ? reason : undefined}
								onClick={(event) => decide(event, "allow")}
							>
								{yes}
							</Button>
						</>
					)
				}
			>
				<div ref={call} data-read="">
					{live.computer && (
						<p className={look.where}>
							{say.on} <strong>{live.computer}</strong>
						</p>
					)}
					{ask.why && <p className={look.why}>{grounds(ask.why)}</p>}
					{ask.why?.by === "publishes" && ask.why.messages.length > 0 && (
						<details className={look.messages}>
							<summary>{say.messages(ask.why.messages.length)}</summary>
							{ask.why.messages.map((message, at) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: two commits may say the same, and their order is kept
								<p key={at}>{message}</p>
							))}
						</details>
					)}
					{outgoing && (
						<blockquote className={look.outgoing}>
							<p>
								<strong>{outgoing.title}</strong>
							</p>
							<p>{outgoing.body}</p>
						</blockquote>
					)}
					{ask.reaches.length > 0 && (
						<div className={look.reaches}>
							<p>
								<Icon name="warning" />
								{ask.lasts ? say.near : say.reaches}
							</p>
							<ul>
								{ask.reaches.map((place) => (
									<li key={place}>
										<code>{place}</code>
									</li>
								))}
							</ul>
							<p>{ask.lasts ? say[ask.lasts] : say.once}</p>
						</div>
					)}
					{/* The title of the computer may leave out anything: where the input is there, it is what is read. */}
					<p id={named} className={shown ? "unseen" : look.call}>
						{ask.call}
					</p>
					{shown && <Call input={shown} helpers={family === "helper"} more={!!ask.cut && !whole} />}
					{/* With nothing else to read, what is asked for is named, so that there is something to have seen. */}
					{!shown && !ask.reaches.length && (
						<p>
							<code>{ask.call}</code>
						</p>
					)}
				</div>
				{live.yours && ask.cut && !whole && ask.step && (
					<Button busy={opening} onClick={show}>
						{say.show}
					</Button>
				)}
				{!live.yours && <p className={look.why}>{say.theirs}</p>}
				{live.yours && why && (
					<p id={reason} className={look.why}>
						{say[why === "never" || (!ask.step && why === "cut") ? "never" : why]}
					</p>
				)}
				<p role="status" className={look.why}>
					{still.early ? say.early : ""}
					{onWay ? (live.offline ? say.offline : say.onWay) : ""}
					{/* Where a button was pressed here, the mark is on it. */}
					{onWay && !chose && (
						<>
							{" "}
							<Dots />
						</>
					)}
					{refusal ? say.refused : ""}
					{problem ? say[problem] : ""}
				</p>
			</Panel>
		</div>
	);
}
