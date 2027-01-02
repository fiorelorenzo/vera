import { fileContent, type Limits } from "@vera/client";
import { address } from "@vera/conversation";
import { announce, FileTile, IconButton, MessageField, plural, useFormats, useWords, words } from "@vera/ui";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Attached, Drafts, Field, LeftOut } from "./drafts";
import { type Reader, Unseen } from "./Unseen";

const all = words({
	it: {
		message: "Messaggio",
		near: "Vicino alla lunghezza massima di un messaggio.",
		over: plural({
			one: "Troppo lungo: togli almeno {n} carattere per inviarlo.",
			other: "Troppo lungo: togli circa {n} caratteri per inviarlo.",
		}),
		notSent: "Il messaggio non è stato salvato sul dispositivo. Riprova.",
		notKept: "La bozza non viene salvata sul dispositivo.",
		attach: "Allega",
		drop: "Rilascia per allegare",
		large: "Troppo grande, il limite è",
		many: plural({ one: "Al massimo {n} file per messaggio.", other: "Al massimo {n} file per messaggio." }),
		unread: "Non riesco ad allegare",
		added: "Allegato",
		needLine: "Per riprendere i file serve la connessione.",
		notBack: "Non riesco a riprendere i file.",
	},
	en: {
		message: "Message",
		near: "Close to the longest a message can be.",
		over: plural({
			one: "Too long: remove at least {n} character to send it.",
			other: "Too long: remove about {n} characters to send it.",
		}),
		notSent: "The message was not saved on the device. Try again.",
		notKept: "The draft is not being saved on the device.",
		attach: "Attach",
		drop: "Drop to attach",
		large: "Too large, the limit is",
		many: plural({ one: "At most {n} file in a message.", other: "At most {n} files in a message." }),
		unread: "Couldn’t attach",
		added: "Attached",
		needLine: "Getting the files back needs a connection.",
		notBack: "Couldn’t get the files back.",
	},
});

const bytes = new TextEncoder();

const carries = (event: DragEvent) => !!event.dataTransfer?.types.includes("Files");

/**
 * Where a message is written, filled with what was left there. It says before sending that the text is too long: a
 * character takes at least a byte, so removing as many characters as there are bytes over is always enough.
 */
export function Composer({
	drafts,
	field,
	limits,
	placeholder,
	disabled = false,
	focus = false,
	stop,
	before,
	reader,
	onSend,
}: {
	drafts: Drafts;
	field: Field;
	limits: Limits;
	placeholder: string;
	disabled?: boolean;
	/** Takes the focus when it appears: where there is a keyboard, not where it would cover the screen. */
	focus?: boolean;
	stop?: Parameters<typeof MessageField>[0]["stop"];
	/** What goes left of the text. */
	before?: Parameters<typeof MessageField>[0]["before"];
	/** Whose model a picture of this field would reach, where there is one. */
	reader?: Reader | undefined;
	/** Resolves once the text and the files of the field are safe in the core. */
	onSend(text: string, files: readonly Attached[]): Promise<void>;
}) {
	const say = useWords(all);
	const formats = useFormats();
	const files = useSyncExternalStore(drafts.subscribe, () => drafts.files(field));
	const [left, setLeft] = useState<LeftOut>();
	const [dropping, setDropping] = useState(false);
	const chooser = useRef<HTMLInputElement>(null);
	const text = useSyncExternalStore(drafts.subscribe, () => drafts.read(field));
	const busy = useSyncExternalStore(drafts.subscribe, () => drafts.isBusy(field));
	const unsaved = useSyncExternalStore(drafts.subscribe, () => drafts.unsaved(field));
	const notSent = useSyncExternalStore(drafts.subscribe, () => drafts.notSent(field));
	const stuck = useSyncExternalStore(drafts.subscribe, () => drafts.notBack(field));
	const area = useRef<HTMLTextAreaElement>(null);
	// In the same step that draws the field: a focus that comes later is lost to a person who is already typing.
	useLayoutEffect(() => {
		const node = area.current;
		if (!focus || !node) return;
		node.focus({ preventScroll: true });
		// After what was left there, where the person stopped.
		node.setSelectionRange(node.value.length, node.value.length);
	}, [focus]);

	const add = (given: Iterable<File>) => {
		if (disabled) return;
		setLeft(undefined);
		const had = drafts.files(field).length;
		const { out, done } = drafts.attach(field, given, limits);
		const told = () => {
			if (out.large.length || out.many || out.unread.length) setLeft({ ...out });
		};
		told();
		void done.then(() => {
			told();
			const names = drafts
				.files(field)
				.slice(had)
				.map((file) => file.name);
			if (names.length) announce(`${say.added}: ${names.join(", ")}`);
		});
	};
	// Dropped anywhere on the screen, files go to the field that is there.
	const drop = useRef(add);
	drop.current = add;
	useEffect(() => {
		const over = (event: DragEvent) => {
			if (!carries(event) || disabled) return;
			event.preventDefault();
			setDropping(true);
		};
		const away = (event: DragEvent) => {
			if (!event.relatedTarget) setDropping(false);
		};
		const let_ = (event: DragEvent) => {
			setDropping(false);
			if (!carries(event) || disabled) return;
			event.preventDefault();
			drop.current(event.dataTransfer?.files ?? []);
		};
		addEventListener("dragover", over);
		addEventListener("dragleave", away);
		addEventListener("drop", let_);
		return () => {
			removeEventListener("dragover", over);
			removeEventListener("dragleave", away);
			removeEventListener("drop", let_);
		};
	}, [disabled]);

	const refused = left
		? [
				left.large.length ? `${say.large} ${formats.size(limits.file)}: ${left.large.join(", ")}.` : undefined,
				left.many ? say.many(limits.files) : undefined,
				left.unread.length ? `${say.unread} ${left.unread.join(", ")}.` : undefined,
			]
				.filter(Boolean)
				.join(" ")
		: undefined;
	// Not sent while one is still being taken in: it would stay behind.
	const taking = files.some((file) => !file.ref);

	// Counted only when it can matter: a character is three bytes at the most.
	const size = text.length * 3 > limits.message * 0.9 ? bytes.encode(text).length : 0;
	const over = size - limits.message;
	const written = (
		<MessageField
			ref={area}
			label={say.message}
			placeholder={placeholder}
			value={text}
			onChange={(next) => {
				// What cannot be saved is said under the field.
				drafts.write(field, next).catch(() => {});
			}}
			disabled={disabled}
			busy={busy || taking}
			refused={over > 0}
			stop={stop}
			before={
				<>
					<IconButton icon="plus" label={say.attach} disabled={disabled} onClick={() => chooser.current?.click()} />
					{/* Any file: on a phone the system offers its photos and its camera here. */}
					<input
						ref={chooser}
						type="file"
						multiple
						hidden
						onChange={(event) => {
							add([...(event.target.files ?? [])]);
							event.target.value = "";
						}}
					/>
					{before}
				</>
			}
			files={
				files.length
					? files.map((file) => (
							<Taken
								key={file.key}
								drafts={drafts}
								field={field}
								file={file}
								// The cross goes with its file: the focus goes where one writes.
								onRemove={() => {
									area.current?.focus();
									drafts.detach(field, file.key);
								}}
							/>
						))
					: undefined
			}
			onPaste={(event) => {
				const given = [...event.clipboardData.files];
				if (!given.length) return;
				// An app that copies formatted words carries a picture of them too: there the words are meant, and nothing is
				// said of the picture. Words that are only the names of the files are not typed.
				const text = event.clipboardData.getData("text/plain").trim();
				const named = given.map((file) => file.name);
				if (text && !text.split("\n").every((line) => named.includes(line.trim()))) return;
				event.preventDefault();
				add(given);
			}}
			note={
				over > 0
					? say.over(over)
					: dropping
						? say.drop
						: notSent
							? say.notSent
							: unsaved
								? say.notKept
								: (refused ??
									(stuck === "too_long"
										? say.many(limits.files)
										: stuck === "offline"
											? say.needLine
											: stuck
												? say.notBack
												: size > limits.message * 0.9
													? say.near
													: undefined))
			}
			onSend={() => {
				setLeft(undefined);
				// Said under the field, also to who comes back to it.
				drafts.send(field, onSend).catch(() => {});
			}}
		/>
	);
	return (
		<>
			{reader && files.some((file) => file.picture) && <Unseen reader={reader} />}
			{written}
		</>
	);
}

/** One file in the field: its name, its picture when it is one, the wait while it is taken in, and a cross. */
function Taken({ drafts, field, file, onRemove }: { drafts: Drafts; field: Field; file: Attached; onRemove(): void }) {
	const [kept, setKept] = useState<string>();
	// One attached before the app was closed is drawn from the device's copy.
	const restored = file.picture && !file.url ? file.ref : undefined;
	useEffect(() => {
		if (!restored) return;
		let url: string | undefined;
		let gone = false;
		fileContent(field, restored).then(
			(content) => {
				if (gone) return;
				url = address(content, restored);
				setKept(url);
			},
			() => {},
		);
		return () => {
			gone = true;
			if (url) URL.revokeObjectURL(url);
		};
	}, [field, restored]);
	return (
		<FileTile
			name={file.name}
			bytes={file.bytes}
			picture={file.picture}
			pdf={file.pdf}
			thumbnail={file.url ?? kept}
			wait={file.ref ? undefined : ""}
			onRemove={onRemove}
		/>
	);
}
