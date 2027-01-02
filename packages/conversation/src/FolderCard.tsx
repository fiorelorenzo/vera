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
		copy: "Lavora su una copia: i tuoi file restano come sono, le modifiche vanno a parte.",
		direct: "Cambia i file direttamente lì.",
		stays: "Resta scelta finché non la togli sopra il campo.",
		yes: "Lavora lì",
		no: "Senza cartella",
		choose: "Scegli cartella",
		notShared: "La cartella non è condivisa.",
		how: (computer: string) =>
			`Per condividerla, apri Vera su ${computer}, premi l'icona della cartella accanto al campo e scegli Nuova cartella.`,
		headless: "Se lì non c'è l'app",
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
		copy: "It works on a copy: your files stay as they are, the changes are kept apart.",
		direct: "It changes the files there.",
		stays: "It stays chosen until you remove it above the field.",
		yes: "Work there",
		no: "Without it",
		choose: "Choose folder",
		notShared: "The folder is not shared.",
		how: (computer: string) =>
			`To share it, open Vera on ${computer}, press the folder icon beside the field and choose New folder.`,
		headless: "With no app there",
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
	// The card says where by the last folders alone; the whole path is one the computer shares, also since the card.
	const said = (ask.path ?? ask.name).replaceAll("\\", "/").toLocaleLowerCase();
	const found = live.folders?.shared.find(({ path }) =>
		`/${path.replaceAll("\\", "/").toLocaleLowerCase()}`.endsWith(`/${said}`),
	);
	const folder = found && live.folders ? { computer: live.folders.computer, path: found.path } : undefined;
	// Not shared yet, on the computer the app runs on: its folder chooser is the way, with no instructions.
	const chooser = folder ? undefined : live.chooser;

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
							{chooser && (
								<Button
									kind="main"
									busy={chooser.busy || (busy && chose === "yes")}
									aria-disabled={busy || chooser.busy || undefined}
									onClick={(event) => {
										if (busy || chooser.busy || !still.accepts(event)) return;
										setFailed(false);
										// What is picked there is shared by its own yes, and taken by this card.
										chooser.pick((picked) => {
											setChose("yes");
											live.actions.workIn(request, picked).catch(() => {
												setChose(undefined);
												setFailed(true);
											});
										});
									}}
								>
									{say.choose}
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
					{folder ? (
						<>
							<p className={look.path}>{visible(folder.path)}</p>
							{/* What the agent's computer said of it, or for one shared since what its folders say. */}
							<p>{(ask.path === null ? found?.copy : ask.copy) ? say.copy : say.direct}</p>
							<p className={look.why}>{say.stays}</p>
						</>
					) : (
						<>
							<p>{say.notShared}</p>
							{!chooser && live.computer && <p>{say.how(live.computer)}</p>}
							{!chooser && (
								<details className={look.headless}>
									<summary>{say.headless}</summary>
									<code>{say.command}</code>
								</details>
							)}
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
