import type { FileRef, Refusal } from "@vera/client";
import { announce, FileTile, Icon, IconButton, useWords, words } from "@vera/ui";
import { isPicture } from "./files";
import look from "./Refused.module.css";

const all = words({
	it: {
		message: "Messaggio non inviato",
		conversation: "Conversazione non avviata",
		outdated: "Questa versione di Vera è troppo vecchia per il server. Aggiornala, poi invia di nuovo.",
		unknown: "La conversazione non esiste più, oppure non hai più accesso. Puoi copiare il testo.",
		notAllowed: "Non hai il permesso di scrivere qui. Chiedi l'accesso a chi gestisce lo spazio.",
		tooLong: "Il testo o un file è troppo grande. Modificalo e invialo di nuovo.",
		noRoom: "Lo spazio per i tuoi file è finito. Togli i file, o chiedi a chi gestisce il server.",
		thisOne: "Questo non è passato",
		later: "Il server è occupato. Invia di nuovo tra poco.",
		answered: "A questa richiesta è già stata data una risposta.",
		held: "Questo dispositivo è nuovo: gli agenti lavorano per lui dopo un sì da un tuo dispositivo, o tra qualche giorno.",
		edit: "Modifica",
		again: "Scrivi di nuovo",
		copy: "Copia",
		copied: "Copiato",
		copyFailed: "Non è stato possibile copiare",
		remove: "Elimina",
	},
	en: {
		message: "Message not sent",
		conversation: "Conversation not started",
		outdated: "This version of Vera is too old for the server. Update it, then send again.",
		unknown: "The conversation no longer exists, or you no longer have access. You can copy the text.",
		notAllowed: "You are not allowed to write here. Ask whoever manages the space for access.",
		tooLong: "The text or a file is too big. Edit it and send it again.",
		noRoom: "No space left for your files. Remove them, or ask whoever runs the server.",
		thisOne: "This one didn’t go",
		later: "The server is busy. Send it again in a moment.",
		answered: "This request has already been answered.",
		held: "This device is new: agents work for it after a yes from a device of yours, or in a few days.",
		edit: "Edit",
		again: "Write again",
		copy: "Copy",
		copied: "Copied",
		copyFailed: "It could not be copied",
		remove: "Delete",
	},
});

const REASONS = {
	outdated: "outdated",
	unknown: "unknown",
	not_allowed: "notAllowed",
	too_long: "tooLong",
	no_room: "noRoom",
	later: "later",
	answered: "answered",
	held: "held",
} as const satisfies Record<Refusal, keyof (typeof all)["en"]>;

/** What the server refused, with why and what can be done. The text is shown whole: it is the person's. */
export function Refused({
	of,
	text,
	files = [],
	refused,
	why,
	onRewrite,
	onRemove,
}: {
	of: "message" | "conversation";
	text: string;
	/** The files that were to go with it, still on this device. */
	files?: readonly FileRef[];
	/** The one of them that was refused, when that is known. */
	refused?: string | undefined;
	why: Refusal;
	/** Puts the text back where it can be written again. */
	onRewrite(): void;
	onRemove(): void;
}) {
	const say = useWords(all);
	const copy = () =>
		navigator.clipboard.writeText(text).then(
			() => announce(say.copied),
			() => announce(say.copyFailed),
		);
	return (
		<div className={look.refused}>
			<p className={look.title}>
				<Icon name="warning" />
				<strong>{say[of]}</strong>
			</p>
			{text && <p className={look.text}>{text}</p>}
			{files.map((file) => (
				<FileTile
					key={file.id}
					name={file.name}
					bytes={file.bytes}
					picture={isPicture(file)}
					pdf={file.media === "pdf"}
					failed={file.id === refused}
					note={file.id === refused ? say.thisOne : undefined}
				/>
			))}
			<p>{say[REASONS[why]]}</p>
			<div className={look.actions}>
				<IconButton icon="trash" label={say.remove} onClick={onRemove} />
				<IconButton icon="copy" label={say.copy} onClick={copy} />
				{/* Sending it again, or shorter, cannot help where there is no leave to write. */}
				{((why !== "unknown" && why !== "not_allowed") || of === "conversation") && (
					<IconButton icon="edit" label={of === "message" ? say.edit : say.again} onClick={onRewrite} />
				)}
			</div>
		</div>
	);
}
