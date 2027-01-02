import type { Ask, RequestId } from "@vera/client";
import { Button, Dots, Panel, useWords, words } from "@vera/ui";
import { type MouseEvent, useEffect, useId, useRef, useState } from "react";
import { useLive } from "./context";
import { focused } from "./focus";
import { visible } from "./parts";
import look from "./Request.module.css";
import { useStill } from "./still";

const all = words({
	it: {
		title: (agent: string, folder: string) => `${agent} vuole lavorare nella cartella ${folder}`,
		on: "Sul computer",
		copy: "Lavora su una copia, che torna come commit.",
		direct: "Scrive direttamente lì.",
		yes: "Lavora lì",
		no: "Senza cartella",
		notShared: "La cartella non è condivisa.",
		how: (computer: string) =>
			`Per condividerla, apri Vera su ${computer}, premi l'icona della cartella accanto al campo e scegli Nuova cartella.`,
		headless: "Se lì non c'è l'app:",
		command: "vera-runner folders share <percorso della cartella>",
		theirs: "Decide chi ha avviato il lavoro.",
		early: "La scheda si era appena mossa: premi di nuovo.",
		onWay: "Invio della risposta",
		offline: "La risposta parte quando torna la connessione.",
		refused: "La risposta non è stata accettata. Riprova.",
		notSaved: "La risposta non è stata salvata sul dispositivo. Riprova.",
	},
	en: {
		title: (agent: string, folder: string) => `${agent} wants to work in the folder ${folder}`,
		on: "On the computer",
		copy: "It works on a copy that comes back as commits.",
		direct: "It writes there directly.",
		yes: "Work there",
		no: "Without it",
		notShared: "The folder is not shared.",
		how: (computer: string) =>
			`To share it, open Vera on ${computer}, press the folder icon beside the field and choose New folder.`,
		headless: "With no app there:",
		command: "vera-runner folders share <path of the folder>",
		theirs: "Who gave the work decides.",
		early: "The card had just moved: press again.",
		onWay: "Sending the answer",
		offline: "The answer leaves when the connection is back.",
		refused: "The answer was not accepted. Try again.",
		notSaved: "The answer was not saved on the device. Try again.",
	},
});

type Folder = Extract<Ask, { kind: "folder" }>;

/**
 * The folder the agent proposes: its name, the computer and whether the work is on a copy, and a yes or a no. One the
 * computer does not share says how to share it, and offers the yes once it is.
 */
export function FolderCard({ request, ask }: { request: RequestId; ask: Folder }) {
	const say = useWords(all);
	const live = useLive();
	const named = useId();
	const [chose, setChose] = useState<"yes" | "no">();
	const [failed, setFailed] = useState(false);
	const card = useRef<HTMLDivElement>(null);
	const still = useStill(card);
	const onWay = live.sending.has(request);
	const refused = live.refused.has(request);
	// The press is held until the core says that the answer is on its way, which holds it from then on.
	useEffect(() => {
		if (onWay || refused) setChose(undefined);
	}, [onWay, refused]);
	const busy = onWay || chose !== undefined;
	const name = visible(ask.name);
	// Shared when the card was made, or since: by its last part, which is the name it goes by.
	const path =
		ask.path ??
		live.folders?.paths.find(
			(path) => path.split(/[\\/]/).filter(Boolean).pop()?.toLocaleLowerCase() === ask.name.toLocaleLowerCase(),
		);
	const folder = path !== undefined && live.folders ? { computer: live.folders.computer, path } : undefined;

	const press = (event: MouseEvent, answer: "yes" | "no", send: () => Promise<void>) => {
		if (busy || !still.accepts(event)) return;
		setChose(answer);
		setFailed(false);
		card.current?.dispatchEvent(new CustomEvent("vera-answered", { bubbles: true }));
		send().catch(() => {
			setChose(undefined);
			setFailed(true);
		});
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
				title={say.title(live.agent, name)}
				foot={
					live.yours && (
						<>
							<Button
								kind="quiet"
								busy={busy && chose === "no"}
								aria-disabled={busy || undefined}
								onClick={(event) => press(event, "no", () => live.actions.decide(request, "deny"))}
							>
								{say.no}
							</Button>
							{folder && (
								<Button
									kind="main"
									busy={busy && chose === "yes"}
									aria-disabled={busy || undefined}
									onClick={(event) => press(event, "yes", () => live.actions.workIn(request, folder))}
								>
									{say.yes}
								</Button>
							)}
						</>
					)
				}
			>
				<div id={named} className={look.folder}>
					{live.computer && (
						<p className={look.where}>
							{say.on} <strong>{live.computer}</strong>
						</p>
					)}
					{ask.path !== null ? (
						<>
							<p className={look.path}>{visible(ask.path)}</p>
							<p>{ask.copy ? say.copy : say.direct}</p>
						</>
					) : (
						<>
							{!folder && <p>{say.notShared}</p>}
							{!folder && live.computer && <p>{say.how(live.computer)}</p>}
							{!folder && (
								<p className={look.why}>
									{say.headless} <code>{say.command}</code>
								</p>
							)}
							{folder && <p className={look.path}>{folder.path}</p>}
						</>
					)}
				</div>
				{!live.yours && <p className={look.why}>{say.theirs}</p>}
				<p role="status" className={look.why}>
					{still.early ? say.early : ""}
					{onWay ? (live.offline ? say.offline : say.onWay) : ""}
					{onWay && !chose && (
						<>
							{" "}
							<Dots />
						</>
					)}
					{refused ? say.refused : ""}
					{failed ? say.notSaved : ""}
				</p>
			</Panel>
		</div>
	);
}
